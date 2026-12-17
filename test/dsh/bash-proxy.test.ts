import { describe, expect, it } from "vitest";
import { bashProxyEnv, DEFAULT_BASH_PROXY, resolveBashProxy } from "../../dsh/bash-proxy.js";

const LOOPBACK = "localhost,127.0.0.1,::1,[::1]";

describe("resolveBashProxy", () => {
  it("defaults to the local mixed port when the config value is absent", () => {
    expect(DEFAULT_BASH_PROXY).toBe("http://127.0.0.1:7897");
    expect(resolveBashProxy(undefined)).toEqual({
      proxy: DEFAULT_BASH_PROXY,
      invalid: false,
    });
    expect(resolveBashProxy(null)).toEqual({ proxy: DEFAULT_BASH_PROXY, invalid: false });
  });

  it("keeps http(s) URLs and gives a scheme-less host:port the http scheme", () => {
    expect(resolveBashProxy("http://127.0.0.1:7897")).toEqual({
      proxy: "http://127.0.0.1:7897",
      invalid: false,
    });
    expect(resolveBashProxy("https://proxy.example:8443")).toEqual({
      proxy: "https://proxy.example:8443",
      invalid: false,
    });
    expect(resolveBashProxy("127.0.0.1:7897")).toEqual({
      proxy: "http://127.0.0.1:7897",
      invalid: false,
    });
    expect(resolveBashProxy("localhost:7890")).toEqual({
      proxy: "http://localhost:7890",
      invalid: false,
    });
    expect(resolveBashProxy("  http://127.0.0.1:7897  ")).toEqual({
      proxy: "http://127.0.0.1:7897",
      invalid: false,
    });
  });

  it("treats an empty or blank value as an explicit off switch", () => {
    expect(resolveBashProxy("")).toEqual({ proxy: undefined, invalid: false });
    expect(resolveBashProxy("   ")).toEqual({ proxy: undefined, invalid: false });
  });

  it("rejects non-http(s) schemes, bare ports and malformed URLs", () => {
    for (const raw of [
      "socks5://127.0.0.1:7897",
      "ftp://127.0.0.1:7897",
      "7897",
      "not a url",
      "http://",
      "http://127.0.0.1:99999",
      42,
      { get: () => "http://127.0.0.1:7897" },
    ]) {
      expect(resolveBashProxy(raw), String(raw)).toEqual({ proxy: undefined, invalid: true });
    }
  });
});

describe("bashProxyEnv", () => {
  it("exports the default proxy for every scheme, loopback bypass and Node env proxy", () => {
    expect(bashProxyEnv(undefined, {})).toEqual({
      HTTP_PROXY: DEFAULT_BASH_PROXY,
      HTTPS_PROXY: DEFAULT_BASH_PROXY,
      ALL_PROXY: DEFAULT_BASH_PROXY,
      NO_PROXY: LOOPBACK,
      NODE_USE_ENV_PROXY: "1",
      http_proxy: DEFAULT_BASH_PROXY,
      https_proxy: DEFAULT_BASH_PROXY,
      all_proxy: DEFAULT_BASH_PROXY,
      no_proxy: LOOPBACK,
    });
  });

  it("writes the lowercase spelling last so the Windows case fold keeps it", () => {
    const keys = Object.keys(bashProxyEnv(DEFAULT_BASH_PROXY, {}));
    for (const name of ["http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
      expect(keys.indexOf(name)).toBeGreaterThan(keys.indexOf(name.toUpperCase()));
    }
  });

  it("overrides every ambient proxy name with the configured proxy", () => {
    const env = bashProxyEnv("http://127.0.0.1:7890", {
      HTTP_PROXY: "http://old.example:1",
      http_proxy: "http://old.example:2",
      HTTPS_PROXY: "http://old.example:3",
      https_proxy: "http://old.example:4",
      ALL_PROXY: "socks5://old.example:5",
      all_proxy: "socks5://old.example:6",
      NO_PROXY: "corp.example",
    });
    expect(env).toMatchObject({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      ALL_PROXY: "http://127.0.0.1:7890",
      http_proxy: "http://127.0.0.1:7890",
      https_proxy: "http://127.0.0.1:7890",
      all_proxy: "http://127.0.0.1:7890",
      NODE_USE_ENV_PROXY: "1",
    });
    expect(env.NO_PROXY).toBe(`corp.example,${LOOPBACK}`);
    expect(env.no_proxy).toBe(env.NO_PROXY);
  });

  it("returns no overlay for an empty or invalid value", () => {
    expect(bashProxyEnv("", { HTTP_PROXY: "http://ambient.example:1" })).toEqual({});
    expect(bashProxyEnv("socks5://127.0.0.1:7897", {})).toEqual({});
    expect(bashProxyEnv("nonsense", {})).toEqual({});
  });

  it("merges loopback entries into an ambient bypass list without duplicates or reordering", () => {
    const env = bashProxyEnv(DEFAULT_BASH_PROXY, {
      no_proxy: "LOCALHOST, .corp.local ,example.com",
    });
    expect(env.no_proxy).toBe("LOCALHOST,.corp.local,example.com,127.0.0.1,::1,[::1]");
  });

  it("reads the ambient bypass list in either casing, preferring the lowercase spelling", () => {
    expect(bashProxyEnv(DEFAULT_BASH_PROXY, { NO_PROXY: "upper.example" }).no_proxy).toBe(
      `upper.example,${LOOPBACK}`,
    );
    expect(
      bashProxyEnv(DEFAULT_BASH_PROXY, {
        no_proxy: "lower.example",
        NO_PROXY: "upper.example",
      }).no_proxy,
    ).toBe(`lower.example,${LOOPBACK}`);
  });

  it("keeps a wildcard bypass list as *", () => {
    expect(bashProxyEnv(DEFAULT_BASH_PROXY, { NO_PROXY: "*" }).no_proxy).toBe("*");
    expect(bashProxyEnv(DEFAULT_BASH_PROXY, { no_proxy: "a.test b.test" }).no_proxy).toBe(
      "a.test,b.test,localhost,127.0.0.1,::1,[::1]",
    );
  });
});
