# Syu 文档索引

这里是公开工程文档索引。内部资料不进公开仓库；工作区同步与公开仓库是两条独立边界，Git 忽略不等于本机隔离。
判断一条材料该放哪一层，看一个问题：*这段文字明天出现在别人的搜索结果里，会不会给群里的人带来麻烦。*

## 一、可公开（进仓库）

| 文档 | 读者 | 内容 |
|---|---|---|
| [`../README.md`](../README.md) | 第一次看这个项目的人 | 一句话定位、判定顺序、模块地图、配置、快速上手、实测数字、已知边界 |
| [`architecture.md`](architecture.md) | 要维护或评估它的人 | 部署形态、主链路、数据契约、状态语义、降级路径、处置模型、控制台、热加载、测试矩阵、设计取舍 |
| [`assets/pipeline.html`](assets/pipeline.html) | 想看清链路的人 | 主链路图（交互式，可导出 PNG） |
| [`assets/modules.html`](assets/modules.html) | 想看清结构的人 | 模块依赖图（交互式，可导出 PNG） |
| [`../PUSH_RULES.md`](../PUSH_RULES.md) | 要提交代码的人 | 入库规则、推送前自检、推错了怎么补救 |
| [`push.md`](push.md) | 要在这台机器上推送的人 | 三条通道的实测结论、remote 怎么换、HTTPS 的两个参数、排错对照 |

这两份文档的口径纪律：只写可核实的东西（能对到代码行、能对到测试输出、能对到配置文件），不写评价性形容词，不写"彻底解决""极大提升"这类无法证实的句子。真实群号、真实 QQ、真实词表、真实群聊原文一律不出现。

## 二、内部资料与数据边界

有内部工作区的维护者从根目录 `守卫机器人方案.md` 进入；公开版本不依赖该文件。原始聊天、用户身份、令牌和逐条映射只允许留在获授权的非同步位置。对外只引用已核实的脱敏结论，区分离线模拟、实际运行和设计目标。

## 三、代码里的文档

| 位置 | 内容 |
|---|---|
| `src/guard/judge.ts` | 终审 system prompt：群规原文、条款口径、输出 JSON schema——判定的真实说明书在这里 |
| `src/guard/screen.ts` | 粗筛 A+B 举证式提示词与证据闸门 |
| `src/console/ui.html` | 控制台单页（内联 CSS/JS，无构建步骤） |
| `src/console/napcat-console.bat` | NapCat 启动器（`chcp 65001` 防中文乱码） |
| `scripts/*.mjs` | 测试脚本（词表、状态、判定、处置、粗筛、学词、判例检索、判定库）+ `replay-notify.mjs` 通知口径重放 + `build-db.mjs` / `labels.mjs` / `build-case-index.mjs` 判定库、人工标签与判例索引 + `restart-console.ps1`，每个自带断言与用途注释，是行为契约的第二份说明 |

## 四、怎么读

- **只想跑起来**：`../README.md` 的[快速上手](../README.md#快速上手)。
- **想改判定逻辑**：先读 [`architecture.md`](architecture.md) 第 3 节（主链路）与第 5 节（数据契约），再看 `src/guard/pipeline.ts` 的 `handleMessage()`。
- **想调阈值/词表**：`../README.md` 的[配置](../README.md#配置) + [`architecture.md`](architecture.md) 第 11 节（热加载，改完 1 秒生效）。
- **想评估能不能上自己的群**：`../README.md` 的[已知边界](../README.md#已知边界) + [`architecture.md`](architecture.md) 第 15 节（设计取舍与代价）。
- **想复盘某条判定**：`data/violations.jsonl` 里找那一行的 `channel`/`rule`/`confidence`/`reason`，抽样相关的看 `sampleRoll` 与 `sampleRate`，然后用 [`architecture.md`](architecture.md) 第 7 节的算法复算。
- **想查一批历史判定**：先 `node scripts/build-db.mjs` 建库，`node scripts/labels.mjs stats` 看概况，或直接用 SQL 查 `decisions` / `effective_cases`（口径见 [`architecture.md`](architecture.md) 第 5 节）。

## 五、维护

改代码后要同步的段落：

| 改了 | 同步哪里 |
|---|---|
| 判定顺序或闸门 | `README.md` 判定顺序表 + `architecture.md` 第 3 节 |
| 新增/删除模块 | `README.md` 模块地图（含行数）+ `architecture.md` 第 4 节 |
| 数据契约字段 | `architecture.md` 第 5 节 |
| 测试脚本或条数 | `README.md` 脚本与测试表 + `architecture.md` 第 13 节 |
| 入库规则 | `PUSH_RULES.md` §7 先加一行变更记录，再改正文 |

文档与代码不一致时，以代码为准，并在 `architecture.md` 第 14 节点名偏差——不要在文档里悄悄改成"看起来对"的样子。
