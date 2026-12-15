# Vendored MSYS2 payload — licenses

The payload (`msys2-usr.tar.gz`) is a verbatim copy of the MSYS2 tree installed at
`C:/msys64/usr`; `manifest.json` lists every one of its files. The license names below
are taken from pacman's own `Licenses` field (`pacman -Qi`), and every path is taken
from pacman's own file list (`pacman -Ql`), so nothing here is inferred or reconstructed.

- `pacman -Q`: 140 packages; 82 of them install files into `usr/` and are therefore represented in this payload.
- `usr/share/licenses/`: 22 package directories, 28 files — all inside the archive, byte for byte.
- 26 of the 82 `usr/` packages ship at least one license text (`/usr/share/licenses/...`, or a `COPYING`/`LICENSE`/`COPYRIGHT`/`NOTICE` file anywhere in their `usr/` file list).
- 56 `usr/` packages declare a license but ship no separate text file; for those, only the declared name exists in this payload.
- 55 installed packages keep every file outside `usr/` (`/etc/`, `/mingw64/`, `/ucrt64/`), so neither their binaries nor their license texts are part of this payload.
- 3 installed packages are meta packages with no files of their own (`base`, `mingw-w64-ucrt-x86_64-cc-libs`, `mingw-w64-x86_64-cc-libs`).

## Packages with files in the payload

| Package | Version | License (pacman) | License text files in the payload |
| --- | --- | --- | --- |
| `bash` | 5.3.20-3 | spdx:GPL-3.0-or-later | — |
| `bash-completion` | 2.18.0-1 | spdx:GPL-2.0-only | — |
| `brotli` | 1.2.1-1 | spdx:MIT | `/usr/share/licenses/brotli/LICENSE` |
| `bsdtar` | 3.8.11-1 | spdx:BSD-2-Clause | — |
| `bzip2` | 1.0.8-4 | custom | — |
| `ca-certificates` | 20260816-4 | spdx:MPL-2.0 AND GPL-2.0-or-later | — |
| `coreutils` | 9.0-1 | spdx:GPL-3.0-or-later | — |
| `curl` | 8.23.0-1 | spdx:MIT | `/usr/share/licenses/curl/COPYING` |
| `dash` | 0.5.13.5-1 | spdx:BSD-3-Clause AND GPL-2.0-or-later | `/usr/share/licenses/dash/COPYING` |
| `file` | 5.48-2 | spdx:BSD-2-Clause | `/usr/share/licenses/file/COPYING` |
| `filesystem` | 2026.10.18-3 | spdx:BSD-3-Clause | — |
| `findutils` | 4.11.0-2 | spdx:GPL-3.0-or-later | — |
| `gawk` | 5.4.1-1 | spdx:GPL-3.0-or-later | — |
| `gcc-libs` | 16.2.0-1 | spdx:LGPL-2.1-or-later AND GPL-3.0-or-later WITH GCC-exception-3.1 AND GFDL-1.3-or-later | `/usr/share/licenses/gcc-libs/COPYING.LIB` |
| `getent` | 2.18.90-6 | LGPL | — |
| `gettext` | 0.22.5-1 | GPL | — |
| `gmp` | 6.3.0-2 | LGPL3 | — |
| `gnupg` | 2.4.9-3 | spdx:GPL-3.0-or-later | — |
| `grep` | 1~3.0-7 | GPL3 | — |
| `gzip` | 1.15-1 | spdx:GPL-3.0-or-later | — |
| `inetutils` | 2.8-1 | spdx:GPL-3.0-or-later | — |
| `info` | 7.2-3 | spdx:GPL-3.0-or-later | — |
| `less` | 710-1 | spdx:GPL-3.0-or-later | — |
| `libargp` | 20260115-1 | spdx:LGPL-3.0-or-later | `/usr/share/licenses/libargp/COPYING.LESSERv3` |
| `libasprintf` | 0.22.5-1 | GPL | — |
| `libassuan` | 3.0.2-1 | GPL | `/usr/share/licenses/libassuan/COPYING` |
| `libbz2` | 1.0.8-4 | custom | — |
| `libcurl` | 8.23.0-1 | spdx:MIT | — |
| `libexpat` | 2.10.0-1 | spdx:MIT | — |
| `libffi` | 3.8.0-1 | spdx:MIT | `/usr/share/licenses/libffi/LICENSE` |
| `libgcrypt` | 1.12.4-1 | spdx:LGPL-2.1-or-later AND GPL-2.0-or-later | — |
| `libgettextpo` | 0.22.5-1 | GPL | — |
| `libgnutls` | 3.8.13-2 | spdx:GPL-3.0-or-later  spdx:LGPL-2.1-or-later | — |
| `libgpg-error` | 1.61-1 | spdx:LGPL-2.1-or-later | — |
| `libhogweed` | 4.0-1 | spdx:GPL-2.0-or-later OR LGPL-3.0-or-later | — |
| `libiconv` | 1.19-1 | LGPL | — |
| `libidn2` | 2.3.8-1 | GPL3  LGPL | — |
| `libintl` | 0.22.5-1 | GPL | — |
| `libksba` | 1.8.1-1 | spdx:LGPL-3.0-or-later OR GPL-2.0-or-later | `/usr/share/licenses/libksba/COPYING` |
| `liblz4` | 1.11.0-1 | spdx:GPL-2.0-or-later | — |
| `liblzma` | 5.8.4-1 | spdx:LGPL-2.1-or-later | — |
| `libnettle` | 4.0-1 | spdx:GPL-2.0-or-later OR LGPL-3.0-or-later | — |
| `libnghttp2` | 1.71.0-1 | spdx:MIT | `/usr/share/licenses/libnghttp2/COPYING` |
| `libnghttp3` | 1.19.0-1 | spdx:MIT | `/usr/share/licenses/libnghttp3/COPYING` |
| `libngtcp2` | 1.26.0-1 | spdx:MIT | `/usr/share/licenses/libngtcp2/COPYING` |
| `libnpth` | 1.8-1 | LGPL | — |
| `libopenssl` | 3.6.5-1 | spdx:Apache-2.0 | `/usr/share/licenses/libopenssl/LICENSE.txt` |
| `libp11-kit` | 0.26.5-1 | spdx:BSD-3-Clause | — |
| `libpcre` | 8.45-5 | BSD | — |
| `libpcre2_8` | 10.49-1 | spdx:BSD-3-Clause WITH PCRE2-exception | — |
| `libpsl` | 0.23.2-2 | spdx:MIT | `/usr/share/licenses/libpsl/COPYING` |
| `libreadline` | 8.3.006-2 | spdx:GPL-3.0-or-later | — |
| `libsqlite` | 3.54.1-1 | spdx:LicenseRef-Sqlite | `/usr/share/licenses/libsqlite/LICENSE` |
| `libssh2` | 1.11.1-1 | BSD | `/usr/share/licenses/libssh2/LICENSE` |
| `libtasn1` | 4.21.0-1 | GPL3  LGPL | — |
| `libunistring` | 1.4.2-1 | spdx:LGPL-3.0-or-later OR GPL-2.0-or-later | — |
| `libutil-linux` | 2.40.2-2 | spdx:GPL-2.0-or-later | — |
| `libxcrypt` | 4.5.2-1 | spdx:LGPL-2.1-or-later | — |
| `libzstd` | 1.5.7-1 | BSD | — |
| `mintty` | 1~3.8.3-1 | spdx:GPL-3.0-or-later | `/usr/share/licenses/mintty/LICENSE`<br>`/usr/share/licenses/mintty/LICENSE.bundling`<br>`/usr/share/licenses/mintty/LICENSE.GPL`<br>`/usr/share/licenses/mintty/LICENSE.Oxygen`<br>`/usr/share/licenses/mintty/LICENSE.PuTTY` |
| `mpfr` | 4.2.2-1 | spdx:LGPL-3.0-or-later | `/usr/share/doc/mpfr/COPYING`<br>`/usr/share/doc/mpfr/COPYING.LESSER` |
| `msys2-keyring` | 1~20260814-1 | spdx:GPL-3.0-or-later | — |
| `msys2-runtime` | 3.6.12-1 | spdx:GPL-3.0-or-later | `/usr/share/doc/Cygwin/COPYING` |
| `nano` | 9.3-1 | spdx:GPL-3.0-or-later | — |
| `ncurses` | 6.6-2 | spdx:MIT | `/usr/share/licenses/ncurses/LICENSE` |
| `nettle` | 4.0-1 | spdx:GPL-2.0-or-later OR LGPL-3.0-or-later | — |
| `openssl` | 3.6.5-1 | spdx:Apache-2.0 | — |
| `p11-kit` | 0.26.5-1 | spdx:BSD-3-Clause | `/usr/share/licenses/p11-kit/COPYING` |
| `pacman` | 6.1.0-29 | spdx:GPL-2.0-or-later | — |
| `pacman-contrib` | 1.10.6-2 | spdx:GPL-2.0-or-later | — |
| `pinentry` | 1.3.3-1 | spdx:GPL-2.0-or-later | — |
| `rebase` | 4.5.0-5 | custom | `/usr/share/doc/rebase/COPYING` |
| `sed` | 4.9-1 | GPL3 | — |
| `tar` | 1.35-3 | GPL3 | — |
| `time` | 1.10-1 | spdx:GPL-3.0-or-later | — |
| `tzcode` | 2026f-1 | spdx:LicenseRef-tz | `/usr/share/licenses/tzcode/LICENSE` |
| `util-linux` | 2.40.2-2 | spdx:GPL-2.0-or-later | — |
| `wget` | 1.25.0-5 | spdx:GPL-3.0-or-later | — |
| `which` | 2.25-1 | GPL3 | — |
| `xz` | 5.8.4-1 | spdx:GPL-2.0-or-later | `/usr/share/doc/xz/COPYING`<br>`/usr/share/doc/xz/COPYING.0BSD`<br>`/usr/share/doc/xz/COPYING.GPLv2` |
| `zlib` | 1.3.2-1 | custom | `/usr/share/licenses/zlib/LICENSE` |
| `zstd` | 1.5.7-1 | BSD | `/usr/share/licenses/zstd/LICENSE` |

## Packages that declare a license but ship no text file in the payload

- `bash` — spdx:GPL-3.0-or-later
- `bash-completion` — spdx:GPL-2.0-only
- `bsdtar` — spdx:BSD-2-Clause
- `bzip2` — custom
- `ca-certificates` — spdx:MPL-2.0 AND GPL-2.0-or-later
- `coreutils` — spdx:GPL-3.0-or-later
- `filesystem` — spdx:BSD-3-Clause
- `findutils` — spdx:GPL-3.0-or-later
- `gawk` — spdx:GPL-3.0-or-later
- `getent` — LGPL
- `gettext` — GPL
- `gmp` — LGPL3
- `gnupg` — spdx:GPL-3.0-or-later
- `grep` — GPL3
- `gzip` — spdx:GPL-3.0-or-later
- `inetutils` — spdx:GPL-3.0-or-later
- `info` — spdx:GPL-3.0-or-later
- `less` — spdx:GPL-3.0-or-later
- `libasprintf` — GPL
- `libbz2` — custom
- `libcurl` — spdx:MIT
- `libexpat` — spdx:MIT
- `libgcrypt` — spdx:LGPL-2.1-or-later AND GPL-2.0-or-later
- `libgettextpo` — GPL
- `libgnutls` — spdx:GPL-3.0-or-later  spdx:LGPL-2.1-or-later
- `libgpg-error` — spdx:LGPL-2.1-or-later
- `libhogweed` — spdx:GPL-2.0-or-later OR LGPL-3.0-or-later
- `libiconv` — LGPL
- `libidn2` — GPL3  LGPL
- `libintl` — GPL
- `liblz4` — spdx:GPL-2.0-or-later
- `liblzma` — spdx:LGPL-2.1-or-later
- `libnettle` — spdx:GPL-2.0-or-later OR LGPL-3.0-or-later
- `libnpth` — LGPL
- `libp11-kit` — spdx:BSD-3-Clause
- `libpcre` — BSD
- `libpcre2_8` — spdx:BSD-3-Clause WITH PCRE2-exception
- `libreadline` — spdx:GPL-3.0-or-later
- `libtasn1` — GPL3  LGPL
- `libunistring` — spdx:LGPL-3.0-or-later OR GPL-2.0-or-later
- `libutil-linux` — spdx:GPL-2.0-or-later
- `libxcrypt` — spdx:LGPL-2.1-or-later
- `libzstd` — BSD
- `msys2-keyring` — spdx:GPL-3.0-or-later
- `nano` — spdx:GPL-3.0-or-later
- `nettle` — spdx:GPL-2.0-or-later OR LGPL-3.0-or-later
- `openssl` — spdx:Apache-2.0
- `pacman` — spdx:GPL-2.0-or-later
- `pacman-contrib` — spdx:GPL-2.0-or-later
- `pinentry` — spdx:GPL-2.0-or-later
- `sed` — GPL3
- `tar` — GPL3
- `time` — spdx:GPL-3.0-or-later
- `util-linux` — spdx:GPL-2.0-or-later
- `wget` — spdx:GPL-3.0-or-later
- `which` — GPL3

## Installed packages with no files in `usr/`

- `mingw-w64-ucrt-x86_64-aria2` 1.37.0-8 — spdx:GPL-2.0-or-later (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-c-ares` 1.34.9-1 — spdx:MIT (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-gettext-runtime` 1.0-1 — spdx:GPL-3.0-or-later AND LGPL-2.1-or-later (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-libgcc` 16.2.0-6 — spdx:GPL-3.0-or-later WITH GCC-exception-3.1 AND GFDL-1.3-or-later (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-libiconv` 1.19.1-1 — spdx:LGPL-2.1-or-later  documentation:spdx:GPL-3.0-or-later (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-libssh2` 1.11.1-2 — spdx:BSD-3-Clause (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-libstdc++` 16.2.0-6 — spdx:GPL-3.0-or-later WITH GCC-exception-3.1 AND GFDL-1.3-or-later (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-libwinpthread` 14.0.0.r598.ge3d18511f-1 — spdx:MIT AND BSD-3-Clause (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-libxml2` 2.15.4-3 — spdx:MIT (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-openssl` 3.6.5-1 — spdx:Apache-2.0 (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-sqlite3` 3.54.1-1 — PublicDomain (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-tcl` 8.6.18-1 — custom (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-tzdata` 2026f-1 — custom: public domain (files under `/ucrt64/`)
- `mingw-w64-ucrt-x86_64-zlib` 1.3.2-3 — spdx:Zlib (files under `/ucrt64/`)
- `mingw-w64-x86_64-binutils` 2.47-4 — spdx:GPL-3.0-or-later AND GPL-2.0-or-later AND LGPL-3.0-or-later AND LGPL-2.0-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-bzip2` 1.0.8-4 — custom (files under `/mingw64/`)
- `mingw-w64-x86_64-crt` 14.0.0.r598.ge3d18511f-1 — spdx:ZPL-2.1 (files under `/mingw64/`)
- `mingw-w64-x86_64-expat` 2.10.0-1 — spdx:MIT (files under `/mingw64/`)
- `mingw-w64-x86_64-gcc` 16.2.0-6 — spdx:GPL-3.0-or-later WITH GCC-exception-3.1 AND GFDL-1.3-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-gdb` 18.1-3 — spdx:GPL-3.0-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-gettext-runtime` 1.0-1 — spdx:GPL-3.0-or-later AND LGPL-2.1-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-gmp` 6.3.0-2 — LGPL3  GPL (files under `/mingw64/`)
- `mingw-w64-x86_64-headers` 14.0.0.r598.ge3d18511f-1 — spdx:ZPL-2.1 AND LGPL-2.1-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-isl` 0.28-1 — spdx:MIT (files under `/mingw64/`)
- `mingw-w64-x86_64-libb2` 0.98.1-3 — custom:CC0 (files under `/mingw64/`)
- `mingw-w64-x86_64-libffi` 3.8.0-1 — spdx:MIT (files under `/mingw64/`)
- `mingw-w64-x86_64-libgcc` 16.2.0-6 — spdx:GPL-3.0-or-later WITH GCC-exception-3.1 AND GFDL-1.3-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-libiconv` 1.19.1-1 — spdx:LGPL-2.1-or-later  documentation:spdx:GPL-3.0-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-libstdc++` 16.2.0-6 — spdx:GPL-3.0-or-later WITH GCC-exception-3.1 AND GFDL-1.3-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-libsystre` 1.0.2-3 — spdx:BSD-2-Clause (files under `/mingw64/`)
- `mingw-w64-x86_64-libtre` 0.9.0-2 — BSD (files under `/mingw64/`)
- `mingw-w64-x86_64-libwinpthread` 14.0.0.r598.ge3d18511f-1 — spdx:MIT AND BSD-3-Clause (files under `/mingw64/`)
- `mingw-w64-x86_64-make` 4.4.1-5 — spdx:GPL-3.0-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-mpc` 1.4.1-1 — spdx:LGPL-3.0-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-mpdecimal` 4.0.1-3 — spdx:BSD-2-Clause (files under `/mingw64/`)
- `mingw-w64-x86_64-mpfr` 4.2.2-3 — spdx:LGPL-3.0-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-ncurses` 6.6-4 — spdx:MIT (files under `/mingw64/`)
- `mingw-w64-x86_64-openssl` 3.6.5-1 — spdx:Apache-2.0 (files under `/mingw64/`)
- `mingw-w64-x86_64-pcre2` 10.49-1 — spdx:BSD-3-Clause (files under `/mingw64/`)
- `mingw-w64-x86_64-python` 3.14.10-1 — spdx:PSF-2.0 (files under `/mingw64/`)
- `mingw-w64-x86_64-readline` 8.3.003-1 — spdx:GPL-3.0-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-sqlite3` 3.54.1-1 — PublicDomain (files under `/mingw64/`)
- `mingw-w64-x86_64-tcl` 8.6.18-1 — custom (files under `/mingw64/`)
- `mingw-w64-x86_64-termcap` 1.3.1-8 — spdx:GPL-2.0-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-tk` 8.6.18-1 — custom (files under `/mingw64/`)
- `mingw-w64-x86_64-tzdata` 2026f-1 — custom: public domain (files under `/mingw64/`)
- `mingw-w64-x86_64-windows-default-manifest` 20260815-1 — custom:Public Domain (files under `/mingw64/`)
- `mingw-w64-x86_64-wineditline` 2.208-1 — spdx:BSD-3-Clause (files under `/mingw64/`)
- `mingw-w64-x86_64-winpthreads` 14.0.0.r598.ge3d18511f-1 — spdx:MIT AND BSD-3-Clause (files under `/mingw64/`)
- `mingw-w64-x86_64-xxhash` 0.8.4-1 — spdx:BSD-2-Clause AND GPL-2.0-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-xz` 5.8.4-1 — spdx:0BSD AND LGPL-2.1-or-later AND GPL-2.0-or-later (files under `/mingw64/`)
- `mingw-w64-x86_64-zlib` 1.3.2-3 — spdx:Zlib (files under `/mingw64/`)
- `mingw-w64-x86_64-zstd` 1.5.7-2 — spdx:BSD-3-Clause OR GPL-2.0-or-later (files under `/mingw64/`)
- `msys2-launcher` 1.5-3 — spdx:MIT (files under )
- `pacman-mirrors` 20260129-1 — GPL (files under `/etc/`)

## Meta packages (no files)

- `base` 2022.06-1 — GPL
- `mingw-w64-ucrt-x86_64-cc-libs` 16.2.0-6 — spdx:GPL-3.0-or-later WITH GCC-exception-3.1 AND GFDL-1.3-or-later
- `mingw-w64-x86_64-cc-libs` 16.2.0-6 — spdx:GPL-3.0-or-later WITH GCC-exception-3.1 AND GFDL-1.3-or-later
