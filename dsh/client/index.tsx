/**
 * The hashline bundle's browser half: one Plugins-page configuration card with
 * five live switches — read, apply_patch, edit, codegraph and diagnostics.
 * The row also carries the saved values (see cordis.patch.yml). Saving from this
 * card writes the row config; the host then reloads the row, and the host-plane
 * plugin re-mounts every live agent with the new switches — so a flip takes
 * effect without restarting the session.
 */
import { useEffect, useState } from "react";
import type { ReactElement, ReactNode } from "react";

/** One settings path operation the host row form accepts. */
interface SettingsPathOp {
  readonly op: "set" | "unset";
  readonly path: readonly string[];
  readonly value?: unknown;
}

/** Reactive page values and the single write command the host supplies for this row. */
interface ConfigPageState {
  readonly value: Record<string, unknown>;
  readonly revision?: number;
  readonly status?: string;
  readonly writable?: boolean;
}

interface ConfigPageForm {
  readonly state: ConfigPageState;
  mutate(operations: readonly SettingsPathOp[], revision: number): Promise<boolean> | boolean;
}

/** The configuration view props the host renders a row's page with. */
interface PluginConfigViewProps {
  readonly view: "summary" | "page";
  readonly form?: ConfigPageForm | undefined;
}

type Translator = (key: string, vars?: Record<string, string | number>) => string;

/** One configuration view render, with the host-injected translator. */
type SettingsProps = PluginConfigViewProps & { readonly t: Translator };

/** The switches, each with its config key, label key, hint key and default. */
interface SwitchSpec {
  readonly key: "read" | "applyPatch" | "edit" | "codegraph" | "diagnostics";
  readonly label: string;
  readonly hint: string;
  readonly fallback: boolean;
}

const SWITCHES: readonly SwitchSpec[] = [
  { key: "read", label: "swRead", hint: "swReadHint", fallback: true },
  { key: "applyPatch", label: "swApplyPatch", hint: "swApplyPatchHint", fallback: true },
  { key: "edit", label: "swEdit", hint: "swEditHint", fallback: false },
  { key: "codegraph", label: "swCodegraph", hint: "swCodegraphHint", fallback: false },
  { key: "diagnostics", label: "swDiagnostics", hint: "swDiagnosticsHint", fallback: false },
];

const ROW_GUTTERS = ["arrow", "native", "bare"] as const;
type RowGutterMode = (typeof ROW_GUTTERS)[number];

/** Read the saved rowGutter mode, defaulting to `arrow` for absent/unknown values. */
function readGutter(value: Record<string, unknown>): RowGutterMode {
  const raw = value["rowGutter"];
  return raw === "native" || raw === "bare" ? raw : "arrow";
}

const GUTTER_LABELS: Record<RowGutterMode, string> = {
  arrow: "gutterArrow",
  native: "gutterNative",
  bare: "gutterBare",
};

const en = {
  swRead: "Read (shadow the host read)",
  swReadHint: "Expose the hashline read tool with hash anchors and shadow the host's read.",
  swApplyPatch: "Apply patch",
  swApplyPatchHint:
    "Expose apply_patch and hide the native edit / write / apply_patch / str_replace_editor tools.",
  swEdit: "Edit (anchored ranges)",
  swEditHint:
    "Expose the single-file edit tool: N anchored range items in one call. It shares anchors, the store and the mutation queue with apply_patch.",
  swCodegraph: "Codegraph tools",
  swCodegraphHint:
    "Expose the eight codegraph graph tools; explore, node and context serve their source as hash rows. Needs the codegraph CLI (1.6.4+); set codegraphPath in the row config to pin an executable outside PATH.",
  swDiagnostics: "Diagnostics",
  swDiagnosticsHint:
    "Expose the diagnostics tool: run cargo check/clippy or tsc and get the reported lines back as hash rows. Needs that toolchain on the machine; a missing one is reported as call text.",
  groupTools: "Hashline tools",
  groupToolsHint: "Toggle each tool live. Turning one off restores the host's own tool.",
  save: "Save",
  saving: "Saving…",
  reset: "Reset",
  saved: "Saved. The host reloaded this row.",
  rejected: "The host refused this save; reset and review your changes.",
  loading: "Loading host settings…",
  unavailable: "Enable this row with the built-in switch to edit its settings.",
  rowSummary: "Read, apply_patch, edit, codegraph and diagnostics switches.",
  gutterGroup: "Row rendering (line-number gutter)",
  gutterGroupHint:
    "How served rows are prefixed. arrow: `12→HASH│content`; native: `12: HASH│content`; bare: no line numbers — rows are bare `HASH│content` with full-base62 anchors (a fresh anchor generation).",
  gutterArrow: "Arrow (12→)",
  gutterNative: "Native (12: )",
  gutterBare: "Bare (no line numbers)",
};

const zh: Record<keyof typeof en, string> = {
  swRead: "读取（遮蔽宿主 read）",
  swReadHint: "启用带哈希锚点的 hashline read 工具，并遮蔽宿主的 read。",
  swApplyPatch: "应用补丁",
  swApplyPatchHint:
    "启用 apply_patch，并隐藏原生 edit / write / apply_patch / str_replace_editor。",
  swEdit: "区间编辑",
  swEditHint:
    "启用单文件 edit 工具：一次调用提交 N 处锚定区间修改；与 apply_patch 共用锚点、存储与变更队列。",
  swCodegraph: "Codegraph 图谱工具",
  swCodegraphHint:
    "启用 8 个 codegraph 图谱工具；explore、node、context 返回的源码会直接带上哈希锚点。需要 codegraph CLI（1.6.4+）；不在 PATH 时在行配置里设置 codegraphPath。",
  swDiagnostics: "编译诊断",
  swDiagnosticsHint:
    "启用 diagnostics 工具：跑 cargo check/clippy 或 tsc，把报错行作为哈希行返回。需要机器上有对应工具链；缺失时以文本提示返回。",
  groupTools: "Hashline 工具",
  groupToolsHint: "实时切换每个工具；关闭后恢复宿主自带工具。",
  save: "保存",
  saving: "正在保存…",
  reset: "重置",
  saved: "已保存，宿主已重新加载此行。",
  rejected: "宿主拒绝了此次保存；请重置后重新检查更改。",
  loading: "正在加载宿主设置…",
  unavailable: "请先用内置开关启用此行后再编辑设置。",
  rowSummary: "读取、apply_patch、区间编辑、codegraph 与 diagnostics 开关。",
  gutterGroup: "行号渲染模式",
  gutterGroupHint:
    "服务行的前缀样式。arrow：`12→HASH│content`；native：`12: HASH│content`；bare：不显示行号——行为裸 `HASH│content`，锚点用完整 base62（全新锚点 generation）。",
  gutterArrow: "箭头（12→）",
  gutterNative: "原生（12: ）",
  gutterBare: "无行号（bare）",
};

const CSS = `
.hashline-settings { display:flex; flex-direction:column; gap:12px; font:inherit; color:var(--dsw-alias-label-primary,#222); }
.hashline-card { display:flex; flex-direction:column; gap:10px; padding:14px; border:.5px solid var(--dsw-alias-border-l2,#ddd); border-radius:8px; }
.hashline-title { margin:0; font-size:13px; font-weight:600; color:var(--dsw-alias-label-secondary,#555); }
.hashline-hint { margin:0; font-size:12px; line-height:1.5; color:var(--dsw-alias-label-tertiary,#888); }
.hashline-rows { display:flex; flex-direction:column; }
.hashline-row { display:flex; align-items:flex-start; gap:16px; padding:10px 0; border-top:.5px solid var(--dsw-alias-border-l2,#eee); }
.hashline-row:first-child { border-top:0; padding-top:0; }
.hashline-text { flex:1 1 auto; min-width:0; display:flex; flex-direction:column; gap:4px; }
.hashline-label { font-size:13px; font-weight:500; }
.hashline-switch { flex:none; position:relative; width:36px; height:20px; border:0; padding:0; border-radius:999px; background:#c8c8c8; cursor:pointer; transition:background .12s ease; }
.hashline-switch.is-on { background:#2f6fed; }
.hashline-switch:disabled { opacity:.5; cursor:default; }
.hashline-knob { position:absolute; top:2px; left:2px; width:16px; height:16px; border-radius:50%; background:#fff; transition:transform .12s ease; }
.hashline-switch.is-on .hashline-knob { transform:translateX(16px); }
.hashline-actions { display:flex; align-items:center; gap:8px; }
.hashline-primary { border:1px solid transparent; border-radius:6px; padding:5px 14px; font:inherit; font-size:13px; cursor:pointer; background:var(--dsw-alias-label-primary,#222); color:#fff; }
.hashline-primary:disabled { opacity:.4; cursor:default; }
.hashline-reset { border:0; background:none; font:inherit; font-size:12px; color:var(--dsw-alias-label-secondary,#555); cursor:pointer; }
.hashline-note { margin:0; font-size:12px; line-height:1.6; color:var(--dsw-alias-label-tertiary,#888); }
.hashline-seg { display:inline-flex; border:.5px solid var(--dsw-alias-border-l2,#ddd); border-radius:6px; overflow:hidden; }
.hashline-seg button { border:0; background:none; font:inherit; font-size:12px; padding:4px 10px; cursor:pointer; color:var(--dsw-alias-label-secondary,#555); }
.hashline-seg button + button { border-left:.5px solid var(--dsw-alias-border-l2,#ddd); }
.hashline-seg button.is-on { background:var(--dsw-alias-label-primary,#222); color:#fff; }
`;

/** Read the switch values out of the saved row config, applying defaults for absent keys. */
function readValues(value: Record<string, unknown>): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const spec of SWITCHES) {
    const raw = value[spec.key];
    out[spec.key] = typeof raw === "boolean" ? raw : spec.fallback;
  }
  return out;
}

/** A native-looking toggle the card owns, so the client half imports no host primitive. */
function Switch(props: {
  readonly checked: boolean;
  readonly label: string;
  readonly disabled?: boolean;
  onChange(checked: boolean): void;
}): ReactElement {
  const { checked, label, disabled = false, onChange } = props;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`hashline-switch${checked ? " is-on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="hashline-knob" />
    </button>
  );
}

/** The row's one-line description on the bundle page. */
function Summary(props: SettingsProps): ReactElement {
  return <>{props.t("rowSummary")}</>;
}

/** The editable three-switch page. */
function RowForm(props: SettingsProps): ReactElement {
  const { form, t } = props;
  const ready = form?.state.status === "ready" && form.state.writable !== false;
  const [draft, setDraft] = useState<Record<string, boolean>>(() =>
    readValues(form?.state.value ?? {}),
  );
  const [gutter, setGutter] = useState<RowGutterMode>(() => readGutter(form?.state.value ?? {}));
  const [baseline, setBaseline] = useState<Record<string, unknown>>(() => form?.state.value ?? {});
  const [revision, setRevision] = useState<number | undefined>(form?.state.revision);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  // WHY: a host reload while the page is dirty must not overwrite the operator's unsaved edits.
  useEffect(() => {
    if (dirty) return;
    setDraft(readValues(form?.state.value ?? {}));
    setGutter(readGutter(form?.state.value ?? {}));
    setBaseline(form?.state.value ?? {});
    setRevision(form?.state.revision);
  }, [form?.state.revision, form?.state.status, dirty]);
  if (!ready) {
    return (
      <p className="hashline-note" role="status">
        {t(form?.state.status === "loading" ? "loading" : "unavailable")}
      </p>
    );
  }
  const toggle = (key: string, checked: boolean): void => {
    setDraft({ ...draft, [key]: checked });
    setDirty(true);
    setMessage("");
  };
  const reset = (): void => {
    setDraft(readValues(baseline));
    setGutter(readGutter(baseline));
    setDirty(false);
    setMessage("");
  };
  const save = async (): Promise<void> => {
    if (form === undefined || busy || revision === undefined) return;
    const base = readValues(baseline);
    const operations: SettingsPathOp[] = [];
    for (const spec of SWITCHES) {
      if (draft[spec.key] !== base[spec.key]) {
        operations.push({ op: "set", path: [spec.key], value: draft[spec.key] });
      }
    }
    if (gutter !== readGutter(baseline)) {
      operations.push({ op: "set", path: ["rowGutter"], value: gutter });
    }
    setBusy(true);
    setMessage("");
    try {
      const accepted = await form.mutate(operations, revision);
      setMessage(t(accepted ? "saved" : "rejected"));
      if (accepted) setDirty(false);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="hashline-settings"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <section className="hashline-card">
        <h4 className="hashline-title">{t("groupTools")}</h4>
        <p className="hashline-hint">{t("groupToolsHint")}</p>
        <div className="hashline-rows">
          {SWITCHES.map((spec) => (
            <div className="hashline-row" key={spec.key}>
              <div className="hashline-text">
                <span className="hashline-label">{t(spec.label)}</span>
                <p className="hashline-hint">{t(spec.hint)}</p>
              </div>
              <Switch
                checked={draft[spec.key] === true}
                label={t(spec.label)}
                disabled={busy}
                onChange={(checked) => toggle(spec.key, checked)}
              />
            </div>
          ))}
        </div>
      </section>
      <section className="hashline-card">
        <h4 className="hashline-title">{t("gutterGroup")}</h4>
        <p className="hashline-hint">{t("gutterGroupHint")}</p>
        <div className="hashline-seg" role="group" aria-label={t("gutterGroup")}>
          {ROW_GUTTERS.map((mode) => (
            <button
              type="button"
              key={mode}
              className={gutter === mode ? "is-on" : ""}
              disabled={busy}
              aria-pressed={gutter === mode}
              onClick={() => {
                setGutter(mode);
                setDirty(true);
                setMessage("");
              }}
            >
              {t(GUTTER_LABELS[mode])}
            </button>
          ))}
        </div>
      </section>
      <div className="hashline-actions">
        <button type="submit" className="hashline-primary" disabled={busy || !dirty}>
          {t(busy ? "saving" : "save")}
        </button>
        <button type="button" className="hashline-reset" onClick={reset} disabled={busy}>
          {t("reset")}
        </button>
      </div>
      {message !== "" && (
        <p className="hashline-note" role="status">
          {message}
        </p>
      )}
    </form>
  );
}

/** The slice of the host's client context this half consumes. */
interface ClientContext {
  effect(execute: () => unknown): unknown;
  locale: {
    register(
      namespace: string,
      dictionaries: { en: Record<string, string>; zh: Record<string, string> },
    ): unknown;
  };
  slots: {
    inject(name: string, contribute: () => Generator<unknown, void, unknown>): unknown;
    register(
      spec: Record<string, unknown>,
      component: (props: SettingsProps) => ReactNode,
    ): unknown;
  };
}

export const name = "dsh-hashline-edit-settings";

export const inject = ["slots", "locale"];

/** Register the locale, the card styles, and the one row-configuration page. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register("hashlineEdit", { en, zh }));
  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.dshHashlineEdit = "true";
    style.textContent = CSS;
    document.head.append(style);
    return () => style.remove();
  });
  ctx.slots.inject("plugins.row.config", function* () {
    yield ctx.slots.register(
      {
        name: "plugins.row.config",
        key: "dsh-hashline-edit#dsh-hashline-edit",
        locale: "hashlineEdit",
      },
      (props: SettingsProps) =>
        props.view === "summary" ? <Summary {...props} /> : <RowForm {...props} />,
    );
  });
}
