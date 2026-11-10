# 中文版 Prompt vs 英文 Prompt：Token 对比（DeepSeek-V4.1-Flash 分词器）

> 注：0.3.11 起 `prompts/zh/` 已删除——运行时只加载英文提示词，中文副本是未使用的死镜像；下表保留为删除前的对比数据。

- 分词器：`deepseek-ai/DeepSeek-V4.1-Flash` 的 `tokenizer.json`（vocab=129,280），`tokenizers 0.23.3`（与 ADR-0020 同基线）
- 语料：`prompts/`（英文 8 个文件）vs `prompts/zh/`（中文逐字对应）
- 计数口径：`{{HASH_LEN}}` 统一渲染为 `3`（与当前 3 字符构建一致）；`add_special_tokens=False`

| 文件 | 英文字符 | 中文字符 | 英文 token | 中文 token | 中/英 |
|---|---:|---:|---:|---:|---:|
| apply-patch.md | 220 | 81 | 47 | 51 | 1.09 |
| apply-patch-guidelines.md | 672 | 290 | 146 | 154 | 1.05 |
| read.md | 1639 | 851 | 422 | 457 | 1.08 |
| read-guidelines.md | 1748 | 888 | 438 | 451 | 1.03 |
| read-snippet.md | 201 | 118 | 53 | 60 | 1.13 |
| undo-last-edit.md | 336 | 143 | 78 | 80 | 1.03 |
| undo-last-edit-guidelines.md | 755 | 349 | 193 | 184 | 0.95 |
| undo-last-edit-snippet.md | 55 | 37 | 17 | 18 | 1.06 |
| **合计(8)** | **5626** | **2757** | **1394** | **1455** | **1.044** |

> 6 个 guidance 文件小计：英文 1324 token，中文 1377 token，中/英 = 1.040

## 结论

**中文 token 更高（略高，合计 +4.4%：1455 vs 1394）。** 中文字符数确实只有英文的约 49%（2757 vs 5626），但 DeepSeek-V4.1-Flash 分词器下英文约 4.04 字符/token、中文约 1.89 字符/token；再加上技术提示里大量代码符号/标识符（`@@<a>`、`*** Begin Patch`、`apply_patch`、`E_*`）在两种语言下是同一批英文 token，中文译文在此之上还要叠加中文实词、虚词与全角标点，token 总数反而略多。

## 微样例

| 英文 | 英文 token | 中文 | 中文 token |
|---|---:|---|---:|
| Read a file | 3 | 读取一个文件 | 3 |
| Apply a patch to one or more files | 8 | 对一个或多个文件应用一个补丁 | 7 |
| one call = one transaction | 5 | 一次调用 = 一个事务 | 6 |
| transaction | 1 | 事务 | 1 |

## 说明与限制

- 结论是“同义内容”的 token 对比；译文越啰嗦越吃亏，若刻意压缩中文（去虚词、缩写）可能追平，但没有证据表明能明显低于英文。
- 只统计内容 token，不含请求/模板开销；8 个文件是当前 dsh 实际加载的 prompt 集（read / apply-patch / undo 的描述与 guidelines）。
- 若目的是省 token，英文更省（本语料约省 4.7%）；采用中文应出于表达/可读性，而非 token 成本。
