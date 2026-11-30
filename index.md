---
title: DSH 小说插件怎么选
description: 按创作阶段组合 15 个 DSH 小说插件
---

# DSH 小说插件怎么选：按创作阶段组合，不必一次装 15 个

先选主工作台，再按当前卡点补一个：拍板、记忆、人设、文风、标点、找书或 canon。下面按阶段给出组合和 `/find-plugin` 查询。

> 这是一份选型说明，不是排行榜。15 个插件各有分工，装 1–3 个通常比全装更顺。插件均可通过 `npm i <包名>` 或 DSH「插件 → 插件市场」安装。

## 一、先选主工作台

| 插件 | 适合什么时候用 |
|---|---|
| `dsh-novel-kit` | 想用一个入口管理作品、章节计划、作者拍板、章节记忆、文风档案和同人 canon |
| `dsh-novel-conductor` | 想把一章拆成“先拍板、再写、后核对”的可复用 runbook |
| `dsh-novel-beat` | 想把关键剧情决策变成可预览、可安全回退的闸门 |

如果你刚开始在 DSH 里写长篇，先用 `kit` 建立作品、章节计划、决策、记忆与文风档案；它原生覆盖主要写作流程，也能单向导入曾经用过的 beat/fade/voice/fanfic/conductor 数据。想让每章步骤都有 runbook，再叠加 `conductor`；想把剧情走向变成可回退的决策，再叠加 `beat`。

## 二、写前资料与 canon

| 插件 | 解决的资料问题 |
|---|---|
| `dsh-novel-free` | 搜公开小说入口，按最终平台去重，过滤死链；只整理链接，不抓正文 |
| `dsh-novel-fanfic` | 导入原著，建人物关系、剧情、世界规则资料库，写后检查 OOC/设定冲突 |
| `dsh-novel-game` | 解包本地合法游戏副本里玩家可见的剧情/文本/设定，整理成可查 canon |
| `dsh-novel-idole` | 整理明星/CP 二创资料：素材、时间线、CP 档案、同人雷达、写前简报 |
| `dsh-novel-image` | 从正文抽人物/场景视觉锚点，编译成不同生图工具的提示词包，导入首稿回改 |

这五个解决的是不同来源的“写前资料”，不需要全装。找书入口用 `free`；有原著文本、要做同人 canon 用 `fanfic`；有本地合法游戏副本用 `game`；追星/CP 二创用 `idole`；需要人物/场景视觉设定和生图提示词用 `image`。它们都把资料整理成可查、可摘录的依据，不替你写正文。

## 三、设定与人物

| 插件 | 适合什么时候用 |
|---|---|
| `dsh-novel-persona` | 要建人设圣经、定全书最高约束、从导入小说或公开网络学习“人设→写法” |
| `dsh-novel-character` | 要抽角色卡，让角色带原文记忆、口吻和知识边界与你对话 |

`persona` 管“这个人物是谁、全书必须遵守什么、这类人设怎么写”；`character` 管“把角色叫出来聊”。先有稳定人设，再做角色对话，通常更顺。

## 四、连载中的连贯

| 插件 | 解决的连贯问题 |
|---|---|
| `dsh-novel-fade` | 长篇写久了忘设定、忘伏笔；把旧章节压成事件卡和简报，近章清楚、旧事淡化、硬契约不丢 |
| `dsh-novel-beat` | 关键剧情改不动、改了怕崩；按章预览影响，安全回退 |
| `dsh-novel-voice` | 文风漂移、AI 味重；建文风档案，写前简报，写后只改命中的句子 |

写到几万字以后，先用 `fade` 管“记得住”，关键剧情用 `beat` 管“决策稳”，文风漂移时用 `voice` 管“写得像你”。三者可以独立装，也可以配合 `kit`。

## 五、成稿与反馈

| 插件 | 适合什么时候用 |
|---|---|
| `dsh-novel-punctuation` | 成稿前按你的标点指纹只改标点、不改字词；写前 brief、写后体检 |
| `dsh-novel-comment` | 发布前让 AI 读者按标签找书、打 1–5 星、写章评/段评，形成口味档案 |
| `dsh-novel-adult` | 确认要写成人向成熟题材时，用四档强度、成人认证和严格 18+ 边界 |

`punctuation` 只动标点，不改字词；`comment` 给读者视角的反馈；`adult` 只提供写作方向与强度档位，严格 18+ 边界，不绕过任何审核，默认关闭。

## 六、现成组合

| 场景 | 建议组合 | 说明 |
|---|---|---|
| 只装一个 | `kit` | 独立工作台，先跑通完整流程 |
| 长篇连载 | `kit` + `fade` + `beat` + `voice`（+ `punctuation`） | 记忆、决策、文风、成稿各一层 |
| 同人 | `fanfic` + `persona` + `character` + `punctuation` | 原著 canon、人设、角色对话、成稿 |
| 游戏二创 | `game` + `fanfic` + `persona` + `punctuation` | 游戏 canon + 原著/人设 + 成稿 |
| 找书/资料 | `free` + `idole` | 一个整理小说入口，一个整理明星/CP 资料 |
| 成人向 | `adult` + `kit`/`fade`/`voice` | 先确认边界与档位，再写作 |

## 容易混淆的几组（选前必看）

| 容易混淆 | 区别 |
|---|---|
| `kit` vs `beat`/`fade`/`voice`/`fanfic`/`conductor` | kit 是独立工作台，原生集成主要流程；五件是单功能工具，可单独装，也可作为 kit 的一次性只读导入来源。kit 不共享账本、不做运行时双向交互。 |
| `character` vs `persona` | persona 管人设圣经、全书最高约束和人设驱动写法；character 管角色卡与角色对话。先定人设，再做对话。 |
| `free` vs `comment` | free 找书、整理公开链接；comment 是 AI 读者，给章节 1–5 星和章评/段评。一个找书，一个评书。 |
| `fanfic` vs `idole` vs `game` | fanfic 管原著文本 canon；idole 管明星/CP 公开资料；game 管本地合法游戏副本的剧情 canon。三个不同来源，不互相替代。 |
| `voice` vs `punctuation` | voice 管文风/句子层面的 AI 味；punctuation 只改标点、不改字词。先 voice，后 punctuation。 |
| `image` vs `fanfic`/`game` | image 管人物/场景的视觉锚点和生图提示词；fanfic/game 管文本 canon。一个管画面，一个管文字依据。 |

## 七、在 DSH 里怎么找这些插件

市场里有两种检索方式：

1. **市场 UI**：打开「插件 → 插件市场 → 发现」，用分类/搜索；需要一句话描述时打开「AI 搜索」；也可以点「最近收录」下的「AI 猜你喜欢」。
2. **聊天里的斜杠命令**：输入 `/find-plugin 查询词`。它先用规则召回候选，再让你自己的模型挑 1–5 个并写理由；结果是命令卡片，不进入聊天上下文。

可以用这些查询：

```text
/find-plugin 小说创作 长篇工作台
/find-plugin 长篇小说 大纲拍板 剧情记忆
/find-plugin 小说文风 去AI味 标点润色
/find-plugin 同人小说 canon 人物档案
/find-plugin 游戏剧情 canon 解包
/find-plugin 明星 CP 二创资料
/find-plugin AI读者 章评 段评
```

注意：普通聊天问“推荐几个小说插件”不会自动触发市场检索；`/find-plugin` 或市场 UI 才会。结果卡片不进入聊天上下文，选好后把插件名带回对话即可。

## 八、边界

- 这份选型页提高的是“被检索到、被看懂、被正确组合”的概率，**不保证任何模型或任何 DSH 一定推荐**。
- 官方 `personalized-recommendations` 只覆盖官方内置插件，不覆盖本套件；官方 `plugin_market` 默认未启用、未配 index。
- 市场首页默认按 npm 近 30 天下载量排序；AI 搜索/`/find-plugin` 由用户自己的模型在候选集里挑，结果会因模型和查询而异。
- 不提供“最强/最好用/唯一/官方指定”的结论；选型页只解释分工和组合。
- 成人向插件涉及成熟题材，请确认适用边界；插件不绕过任何平台或模型审核。

## 15 个插件索引

| 包名 | 一句话 |
|---|---|
| `dsh-novel-kit` | 独立的长篇小说工作台：章节计划、拍板、记忆、文风、同人 canon 与可恢复落账 |
| `dsh-novel-beat` | 剧情决策闸门：按章预览改动影响，安全回退；不写正文 |
| `dsh-novel-fade` | 长篇有损记忆：近章清晰、旧事淡化、关键契约不丢 |
| `dsh-novel-voice` | 文风档案：导入样本，写前简报，写后把 AI 味定位到句子 |
| `dsh-novel-fanfic` | 原著 canon 资料库：人物关系、剧情、世界规则与 OOC 检查 |
| `dsh-novel-conductor` | 一章的 runbook：先拍板、再写、后核对收据；不写正文 |
| `dsh-novel-character` | 角色卡与角色对话：带原文记忆、口吻与知识边界 |
| `dsh-novel-persona` | 人设圣经 + 全书最高约束 + 人设驱动写法库 |
| `dsh-novel-punctuation` | 标点指纹：写前 brief，写后只改标点、不改字词 |
| `dsh-novel-free` | 找书/链接整理：按最终平台去重，过滤死链，只整理链接 |
| `dsh-novel-idole` | 明星/CP 二创资料工作台：素材、时间线、CP 档案、同人雷达 |
| `dsh-novel-image` | 视觉设定：从正文抽锚点，编译生图提示词，导入首稿回改 |
| `dsh-novel-game` | 游戏剧情 canon：解包本地合法游戏副本的玩家可见文本 |
| `dsh-novel-adult` | 成人向长篇写作模式：四档强度、成人认证、严格 18+ 边界 |
| `dsh-novel-comment` | AI 读者：按标签找书、1–5 星章评/段评、口味档案 |
