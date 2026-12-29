# Third-party notices

## dsh-ops

The `glob` capability and the Windows Bash IPC proxies are vendored verbatim from
[dsh-ops](https://github.com/T-Auto/dsh-ops) under the MIT License:

    MIT License

    Copyright (c) 2026 T-Auto and the dsh-ops contributors

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

Vendored paths: `vendor/dsh-ops/lib` (compiled modules reachable from the bundled
shell/glob tools) and `vendor/dsh-ops/runtime` (prebuilt worker and IPC proxies).
The upstream source tree (`src`, `native`) is not shipped: only the runtime subset
the bundle imports is kept and maintained here.

## MSYS2

[`msys2-usr.tar.gz`](https://github.com/DreamsTOF/dsh-msys2-runtime/releases) is a snapshot of the MSYS2 `usr` tree as installed
on the build machine (140 packages, `pacman -Q` recorded in
`vendor/msys2/manifest.json`). See `vendor/msys2/LICENSES.md` for the inventory and
the location of bundled license texts. MSYS2 itself is distributed
under the terms of its component packages; see <https://www.msys2.org/> and the
per-package license files in the archive before redistributing.

## dsh-infocus

`lib/output-denoise.js` is adapted from [dsh-infocus](https://github.com/HinataYoki/dsh-infocus)
0.1.1 (MIT), specifically its program-level echo compaction and transparent
preview reuse design (`src/output.js`, `src/hooks.js`), rewritten for this
plugin's tool value shapes.

    MIT License

    Copyright (c) 2026 天幽yoki

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.
