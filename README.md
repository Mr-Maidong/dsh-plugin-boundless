# dsh-plugin-boundless（无边画板）

把 [无边画板 Boundless](https://github.com/Mr-Maidong/archboard) 装进 DeepSeek Harness：会话页头多一个「画板」按钮，点开是一块可以画系统架构图的面板；同时 Agent 拿到 `canvas_*` 工具，**在同一个画布上画**。

![林业政务系统 · 三横四纵总体架构——在 Boundless 画板上画的示例（画板导出的 PNG）](docs/preview-architecture.png)

*上图就是画板里画的一张「林业政务系统 · 三横四纵总体架构」：三横（业务应用层 / 数据资源层 / 基础设施层）+ 四纵（政策法规 / 标准规范 / 安全保障 / 运维管理），30 张卡片、3 条层带、4 张竖卡，图标来自内置素材库；图是从画板直接导出的一整张 PNG，没有再做后期。*

关键不在于「多一个面板」，而在于**模型画的和你画的，是同一张图**：同一条撤销历史、同一个本地存档、同一套图层树与导出。Agent 下笔之后你按 ⌘Z 能撤，你改完的图 Agent 下一轮读到的是最新状态。

仓库：<https://github.com/Mr-Maidong/dsh-plugin-boundless>（topic：`dsh`、`dsh-plugin`、`deepseek-harness`）

## 装

插件目录跟着 profile 走：

```bash
# 从 GitHub 装
dsh plugin install git+https://github.com/Mr-Maidong/dsh-plugin-boundless.git

# 或本机路径
dsh plugin install D:/Workbase/dsh-plugins/dsh-plugin-boundless
```

装上之后页头就有按钮。画板目录默认是 `D:/Workbase/AgentBase/archboard`；换地方改插件行的 `config.appRoot`：

```yaml
- id: boundless
  name: dsh-plugin-boundless
  config:
    appRoot: D:/path/to/archboard
    exportDir: .boundless      # canvas_export 落盘的目录（相对 Session 工作目录）
    callTimeoutMs: 60000
```

`appRoot` 里需要有 `index.html` / `app.js` / `app.css`。配置写错时插件日志里会直接说明缺什么，面板上也会显示原因并给一个「去看诊断」的入口（`/plugins/boundless/health`）。

## 怎么用

**用鼠标**：页头点「画板」→ 面板从按钮下方展开 → 直接画。画板和独立打开时功能完全一样（它自带的 AI 坞由父页面隐藏，因为在这里对话本身就是 Agent）。

**让 Agent 画**：

| 工具 | 作用 |
| --- | --- |
| `canvas_status` | 现在有没有画布、在哪个 Session、`appRoot` 是否可用 |
| `canvas_help` | 动作清单与字段表。**画布没打开也能用**：此时答案来自画板自带的 `docs/agent-api.md` |
| `canvas_icons` | 搜插件内置图标库 **Energy Icons**（2063 个，MIT）：`{q:"solar"}` → `ref: "energy:solar-panel"`，写进 `icon` |
| `canvas_call` | 执行一个动作（`create` / `connect` / `topology` / `mermaid` / `update` / `undo` …，共 28 个） |
| `canvas_export` | 导出 PNG 并落盘，返回路径 |
| `canvas_open` | 只报告状态与打开方式，不替用户点按钮 |

一批典型的话：

> 帮我把现在这块画板上的卡片都换成冷绿色系。
> 画一张三层架构图，接入层三张卡片，服务层对应连下来，用折线。
> 把这块画布导出成 PNG，放到项目根目录。

## 它是怎么接上去的（以及为什么这么接）

画板是一份**零依赖的静态前端**：`app.js` 约 400KB 手写 DOM 渲染器，加 70KB 样式。把它重写成 React 组件等于换一个工具，所以插件采取的做法是：

```
浏览器
├── 页面（DSH Web GUI）
│   ├── 页头按钮  CanvasTrigger   slot: conversation.session.header.utilities
│   └── 浮窗      CanvasSheet     slot: shell.overlay
│        └── <iframe src="/plugins/boundless/app/?canvas=…">
│              └── 原样的无边画板 + 注入的桥（frame-bridge.js）
│
Host
├── /plugins/boundless/app/*   匿名路由：把画板这一份静态前端原样发给浏览器
├── /plugins/boundless/icons   匿名路由：素材库（Energy Icons 2063 个）的分类 / 搜索
├── /plugins/boundless/{hello,claim,result,bye,health}   要求登录态：面板接口
└── /api/boundless/*           要求登录态：浏览器从这里取活、交回执
```

一次「Agent 画一笔」的完整路径：

1. 模型调 `canvas_call { tool: 'create', args: { type: 'card', title: '网关' } }`；
2. Host 把这次调用放进桥（`src/mailbox.js`）的队列，等面板来取；
3. 面板正在长轮询 `/api/boundless/claim`，取到这活，`postMessage` 转发给 iframe；
4. iframe 里的桥调 **画板自己的控制台接口** `window.archboard.call('create', {…})`；
5. 结果原路返回：`postMessage` → `/api/boundless/result` → Host 把 `canvas_call` 的返回值交给模型。

第 4 步是整件事的关键：桥调的是画板**对外公开的 API**（`docs/agent-api.md` 里那 28 个动作，JSON 进 JSON 出），而不是模拟鼠标、也不是绕开 UI 改数据。所以走这条路画出来的东西，和用鼠标画出来的完全一样 —— 连 `warnings`（字段写错、越界）与 `clamped` 都是画板自己给的。

几个刻意的取舍：

- **iframe 不加 `sandbox`**：画板的工程存档存在 IndexedDB 里，opaque origin 会把它禁掉。
- **画板源码一个字不改**：父页面只做三件事 —— 注入 `<base>`、注入一段隐藏 AI 坞的样式、注入桥脚本；都在发出去的那一刻拼在 HTML 里（不是运行期往 iframe 里塞 `<style>`，那样首帧会先闪一下那个坞）。
- **隐藏的只有 AI 坞那五个 id**（`#aiDock`、`#aiBar`、`#aiPanel`、`#aiMenu`、`#aiCfgWrap`）。**`#mmWrap` 不在名单里**：那是画板自己的「Mermaid 渲染」弹窗（以前从组件库的泳道图模板进去，组件库换成素材库后那个入口没了，`canvas_call {tool:'mermaid'}` 照旧能画）；压掉它就会出现「图是 Agent 画的，我自己画不了」。
- **要收面板得是明确动作**：页头那颗芯片（开关）或者 Esc。曾经还跟着一条「点面板外面就收起」，去掉了 —— 面板压在会话区上，人正对着画板干活、随手点一下对话就没了，等于每点一次都要重开一次；顶栏那颗 `×` 也去掉了，顶栏只留四颗图标按钮（图层 / 属性 / 适应窗口 / 导出 PNG），文案进 `title` 与 `aria-label` —— 顶栏窄一点，画板就宽一点。这四颗都是**描边图标**（`fill: none` + `stroke: currentColor`），和画板工具栏那一排同一种画法。
- **Esc 只在画板没消费它的时候才收面板，而且要等画板先表态**：画板自己在多处用 Esc（关线宽浮层/取色器、关 Mermaid 弹窗、清空选中），那些地方会 `preventDefault()`。桥注入在 `<head>`、`app.js` 在 `<body>` 末尾，同一个 `window` 上的冒泡监听按注册顺序跑 —— 轮到桥的时候画板的消费者还没执行，当场看 `defaultPrevented` 一定是 `false`。所以桥把最终判断推迟一轮（派发结束后再看一眼）。代价是「只清空选中」那一档画板不 `preventDefault`，仍会连带收起面板 —— 在不动画板源码的前提下，这是能取到的最好折中（总比按 Esc 关个取色器、面板跟着消失、正在跑的 `canvas_*` 只能等超时好）。
- **画板页重新加载 / 重连时，挂着的调用当场落地**：iframe 一换文档，对面那份画板的回话就再没人接；不主动 reject 的话，`canvas_call` 只能干等 Host 的 60s 超时，最后给模型一句「超时未回话」。收起浮窗不再算 —— 它不断连，调用会照常跑完（见下面「就绪不再等面板点开」那条）。iframe 重新加载（画板页自己 reload、换 session 重建连接）才会重新握手，并让挂着的调用当场落地。
- **不拷贝画板**：`appRoot` 是活的路径，画板升级了插件不用动。
- **`canvas_help` 不依赖画布**：查字段这件事不该被「用户还没点开面板」挡住。
- **只有一条顶栏**：画板自己那一条（`#bar`）里本来就写着品牌名和整排工具，面板再顶一条自己的标题栏就成了「双层 header」，名字还写了两遍。做法是让面板那条顶栏**压在画板这一行上**：它绝对定位、46px（正好是画板的 `--bar-h`）、背景透明、空白处 `pointer-events:none`，画板那边则用 `#bar { padding-left: var(--bl-head-w) }` 让出等宽空位，并把重复的品牌名藏掉。宽度是面板实测后经桥写成 `--bl-head-w` 的（随语言和状态文案变），首帧兜底 340px。这条顶栏的字色跟 DSH 走（`--dsw-alias-*`），底却是画板自己的那一行 —— 所以「画板的 palette 跟着 DSH 的明暗走」是这条设计成立的前提（见下一条）。另一个代价是留白把画板那一行整体右推，窄面板下画板自己的右侧按钮（导入 / 导出工程包）本来就在滚动区里，现在要多滚一点。
- **主题跟着 DSH 的浅色 / 深色**。面板自己那一层本来就全是 `--dsw-alias-*`（自动跟随），真正要做的是画板那一侧：它只有一套暗色 palette。做法是读 DSH 的主题服务 —— `ctx.get('theme')` 拿 `getTheme().active.colorScheme`，变更只走 `theme/change` 这一条通道（`cordis_inspect` 里 client 的 `theme` 服务与 `theme/change` 事件就是这么写的）；明暗经桥写成画板文档 `html` 上的 `bl-light`，再由注入样式把画板那套 palette **整层换成浅色**（`--void/--base/--plate/--hair/--wire/--text/--dim/--faint/--sig` 全套，外加它 CSS 里那批写死的「往白里提一点」—— 网格、悬停、选中、滚动条、选区 —— 按同一处重新声明一遍，把提亮换成压暗）。面板里那块画布兜底底色也跟着明暗有两套值（`data-bl-theme`），否则浅色下 iframe 首帧到达前会先闪一块黑。两条边界：**画布上那些图元的颜色是数据**（每个元素自己的 fill / color，跟主题无关，也不该被改），**导出仍然是暗底** —— 画板自己的 `buildExportCanvas` 一上来就铺 `#0a0a0a`，那是它的导出行为，不在这一层改。
- **导出 PNG 挪到顶栏最右侧**：那颗按钮不再挂在面板顶栏（左边那簇）里，而是由桥插进画板自己顶栏的最后一组（`#bar .group.right`，`margin-left: auto` 那一组）的末尾 —— 于是它和「导入 / 导出工程包」并排、在这一行的最右端，用的是画板自己的按键样式和气泡，点了把消息转给面板，真正落盘的还是面板那套（`exportPNG`，和 `canvas_export` 同一个实现）。顺带把顶栏收紧了：组与组之间 9px+9px → 5px+5px，方键 30px → 26px，分隔线两侧 2px → 1px，右内边距 10px → 6px。
- **浅色下的画布框 / 画布名，外加两处手感修正**：画布框、四角角标、画布名在画板自己的 CSS 里写的都是「白」（`border: rgba(255,255,255,.45)`、`--tk: .55`、`color: #dcdcdc`）—— 浅底上等于看不见，名字也太淡；浅色下分别换成 `--wire-2`、`rgba(0,0,0,.45)`、`--text`。另外画布名加大两号（18px → 20px），画布与元素那八个控制锚从直角改成 2px 圆角（画板自己写的是 `border-radius: 0`）。
- **气泡（tooltip）也跟着明暗走**：画板自己把气泡写死成 `#161616` 底 + `#2f2f2f` 边 + 一层很重的黑投影，浅色主题下是一块突兀的黑方块；浅色下换成浮层底色 + 发丝线，投影也收到 `0 8px 24px / 18%`。
- **悬浮卡片的投影只在自己展开时给**：收起时卡片只是移出视口 24px，而投影的模糊半径有 36px —— 漏进画布就是「画布边上挂着一道影」（左边是图层栏、右边是属性面板，两处都按这个修）。
- **背景板（画布区那层底）**：原来画板是纯黑 `#000` + 24px 点阵 + 120px 细线 + 左上角一层白光暗角，四样叠在大屏上很刺眼也吵。现在底色取 DSH 面板同色（暗 `#171717` / 浅 `#fafafa`，画布区和面板连成一片），网格只留 24px 疏点（暗色 6% 白、浅色 5% 黑），细线与暗角都去掉。想更省事、一点网格都不要的话，把 `#gridDots` 那条也设成 `display: none` 就是纯色。覆盖用的选择器是 `html:root` / `html #gridDots` 这一级：画板自己的是 `:root` / `#gridDots`，同级靠顺序不稳，高一级才稳。
- **画板自己的界面也按使用者的要求动了四处**（前两处是注入样式、第三处只动它自己的 class、第四处只改显示出来的字，画板源码一个字不改）：鸟瞰图整块不显示（`#mmBlock`，画板自己的 M 键照旧能用，只是它开关的那块东西不再占位置）；属性面板改成贴在画布右上角的浮层、**默认收起**，开合由面板顶栏那颗「属性」按钮说了算（经桥挂 `html.bl-insp-open`；收起时只是移出视口，画板照旧往里渲染，所以点开就是最新内容）。右栏随之不再占位（`--rail-w: 0` 加 `#viewport { right: 0 }`），画布铺满整个宽度。图层栏本来就是这个形状（`body.layers-open` 一个 class、滑入滑出、开着时把 `#viewport` 往右推 236px），现在按用户的要求改成**和属性面板一样的悬浮卡片**（`html #layers` 固定定位 + 圆角描边投影，`html body.layers-open #viewport { left: 0 }` 不再推画布）；「打开」那一半仍用画板自己那条规则（特异性更高），所以它的 `⌘\` 与 `⌘K` 照旧能用；但它开画板时会自己先打开（`bindChrome()` 里那句 `add('layers-open')`），所以桥在它第一次挂上这个 class 时把它摘掉 —— **默认隐藏**（见下面「晚到」那条）；开合还是那一个 class，所以画板自己的 `⌘\` 与 `⌘K` 照旧能用，桥用 `MutationObserver` 把现状回报给面板，顶栏那颗「图层」按钮只跟着亮/灭，两边不会各记各的账。快捷键标签也换成了 Windows 的说法：画板把组合键一律写成 Mac 的 `⌘`（`title="⌘\ 图层栏"`、图层栏里的 `⌘K`），可它的判断本来就是 `ev.metaKey || ev.ctrlKey` —— `Ctrl+\`、`Ctrl+K` 一直按得出来，只是标签没跟着换；桥把顶栏 / 底部提示栏 / 图层栏 / toast 里露出来的 `⌘` 换成 `Ctrl+`（文字节点和 `title`、`data-tip` 都改，因为画板的气泡是从 `data-tip` 取的），`#viewport`（画布内容，里面真有个 `⌘` 字符也不该被改写）与检查器（显示的是元素属性值）不碰。这四处只在这个面板里生效：单独打开画板（不走 DSH）看到的还是它原本的样子。
- **面板顶栏三颗图标按钮也有了气泡**（适应窗口 / 图层 / 属性）：原来只有原生 `title`（又慢又不跟主题）。现在挂 `data-tip`，用和页头那张「画板」芯片同一套 `.bl-tip` / `.bl-tipLabel` / `data-side="bottom"`（`--dsw-alias-tooltip-*`，明暗自动跟）；悬停 200ms 后出、聚焦立刻出、离开或失焦就收；`aria-label` 留着当无障碍名。
- **顶栏激活态不再铺黑底**：画板给激活的按钮铺 `#313134`（浅色下就是一块黑板），`#snapBtn.active` 也一样。现在底透明、图标用信号色（暗 `#d8a24a` / 浅 `#a96f08`）。面板自己的「图层 / 属性」开关原先停在悬停底色上，也一并改成只亮图标（品牌色）。顺带补了浅色下一直缺的三条：顶栏图标字色 `--dim`（原来是 `#c8c8c8`，白底上太淡）、悬停不再变白（原来 `#fff`，白底上直接消失）、「导入 / 导出工程包」那种 `.i-solid` 实心图标（原来写死白色，浅色下完全看不见）。
- **图层栏顶部的「图层 / 素材库」切换胶囊，浅色下是一块黑板**：画板给 `.lp-tab.on` 铺的是实色 `#26262b` + 白字，之前的浅色覆盖只改了字色和描边、没改底色 —— 浅色下选中的那格照样是黑底。现在补上 `background: rgba(0, 0, 0, .12)`（和同页 `.seg button.on` 的浅色态同一档），字用 `--text`；暗色不动。
- **图层树的选中态 + 右键菜单，浅色下也看不见 / 看不清**：画板 `.lp-row.sel .lp-name{color:#fff}`、`.lp-row.canvas .lp-name{color:#e8e8e8}` 在浅底上等于隐形（选中了反而看不见），`.lp-row:hover` 的 5% 白、`.lp-sub/.lp-badge` 的白描边、`::before` 的 10% 白竖导引线、文字元素那档 `#e5e7eb` 的图标色也都是「往白里提」那一套 —— 浅色下分别换成 `--text`（仍是「只高亮文字 + 600 字重」）、5% 黑悬停、浅灰描边/底、10% 黑导引线、`--dim` 图标。图层右键菜单 `#lpMenu` 共用的是画板的深色毛玻璃（`rgba(20,20,20,.78)`），字却跟着被我们压深成 `--text` 的深色 → 深字压暗底，整张菜单看不清：浅色换成 `rgba(255,255,255,.94)` 白底 + 浅描边 + 轻投影，悬停 6% 黑、分隔线 8% 黑、图标 `--dim`→`--text`、危险项从浅粉 `#f0b6ad` 换成 `#b42318`（浅红底）。暗色一字未动。
- **顶栏的键一律 26×26 方键**：原来只有工具 / 分组 / 取消分组三组收到 26px，撤销、重做、复制、删除、吸附、导入、导出还走默认的 `padding: 0 8px`（36px 宽，比别的宽一截）。现在 `html #bar button, html #bar button.tool, html #bar #groupBtn, html #bar #ungroupBtn { width: 26px; min-width: 26px; padding: 0 }` —— 对齐组那 8 颗也一视同仁（原来单独给的是 `padding: 0 5px`）。
- **删除按钮从顶栏去掉**：`html #bar #delBtn { display: none !important }`（键盘上的 Delete / Backspace 照旧能删，只是顶栏不再露这一颗）。
- **面板顶栏三颗（适应窗口 / 图层 / 属性）和画板工具栏的键长一样**：去掉那圈描边 —— 无边框的 26×26 方键、平时次级字色、悬停淡底 + 主字色、开着时只亮图标（品牌色）。气泡也改成画板自己的形制（`.bl-tip--bar`：12.5px 字、6×9 内边距、5px 圆角、0.32s 果冻弹出），颜色仍走 DSH 的 tooltip token；悬停 0.2s 出、聚焦立刻出、离开就收。
- **底部栏的数值不再加粗**：右下角缩放百分比 `#hint .zoom` 和 `X / Y / 选中 / 元素` 的 `#readout b` 都是 600，现在都是 400（靠 `--text` 的色差立住，不靠字重）。
- **修「默认隐藏图层栏」在真页面上时灵时不灵**：画板的 `boot()` 里先 `await loadStored()`（IndexedDB），`bindChrome()` 跑得晚于 `DOMContentLoaded` 时，桥那一次「摘掉 layers-open」就落空了 —— 侧栏又默认开着。同一个原因还让顶栏的 `⌘ → Ctrl+` 与导出按钮一起落空（顶栏那时还没搭出来）。现在桥盯着 `body` 的 class：第一次见到 `layers-open` 就摘掉（只摘一次，之后用户的 `⌘\` / `⌘K` 照旧）；另以 120ms 的间隔等 `#bar .group.right` 出现，然后补做标签改写、导出按钮和默认隐藏（最多等 10 秒）。这三条都有回归测试盯着，其中两条专门模拟「顶栏晚到」。

- **激活色换成 DSH 的蓝**：顶栏的 `.active`（工具、吸附…）不再用画板的琥珀信号色，改走 DSH 的蓝色色板 —— 深色 `--dsw-static-blue-400`（#60a5fa）、浅色 `--dsw-static-blue-600`（#2563eb）。面板读好之后随 `theme` 消息把同一个值（`--bl-accent`）送进 iframe：画板顶栏的激活态和面板自己的「图层 / 属性」开关共用一盏灯；没有主题消息（比如单独打开画板页）时退回画板自己的信号色。画笔的墨色也用它。
- **操作工具里多了一支「画笔」**：点在画板自带工具后面（`#blBrushBtn`，仍是 26×26 的方键、走画板自己的气泡）。点一下进入自由绘制 —— 画布上光标变十字、画板工具那颗激活灯让位给画笔；按住拖就能画（预览画在 `#stage` 里自己那层 svg 上，平移缩放跟着动），松手走画板自己的 `create` 落成一张内联 SVG 的 `image` 元素，于是能选中 / 拖动 / 删除 / 撤销、跟着工程存档、导出 PNG 也带得走；落盘后顺手放开新元素的选中，不会每笔多一圈选择框。再点一下画笔、点别的工具、按 Esc 或按画板的字母快捷键都会退出；带修饰键的（Ctrl+Z 等）不打断。桥在 `window` 的捕获阶段接 pointerdown，所以画板不会把这一下当成选择 / 拖动。
- **浮窗宽度 = 聊天区宽度，左右各 12px**：以前量的是 `[data-conversation-tabs]` 的父元素（表头里那条标签台，带 20/28px 的内边距，比会话列窄一截），还封顶 1280、最少 320、居中留 12px。现在按 `[data-conversation-region="chat"]`（会话列里那块 `.body`，宽度就是整列）算：`width = 聊天区宽 − 24`、`left = 聊天区左 + 12`、`top` 跟聊天区顶边（标题栏下沿）+ 8；挂 `ResizeObserver` 跟着会话列宽度变化（侧栏收起 / 右侧面板开合）重新量。量不到聊天区时退回窗口宽（仍左右各 12px）。
- **「属性」那颗按钮的图标简化了**：原来三根滑杆、滑钮是 r=2 的描边圈 —— 行距 3.6px 而圈径 4px，滑钮上下相压、横线又从圈里穿过去，16px 下糊成一团（同一排的「适应窗口」「图层」都清清楚楚，就它看不清）。现在减成两根滑杆，滑钮做实心（r=1.7），行距 5.2px；其余两颗按钮和数值的 −/+ 都没动。
- **浮窗四周都有影，底是叠了实色的**：以前只有一层朝下的影（`0 18px 48px`），顶边和两侧没有 —— 浅色下聊天底和面板同色，边上的字看着像贴进面板里。现在影是「一圈不偏心的（`0 0 24px`）+ 朝下远影（`0 24px 64px`）」，深色再单独一套更实的；浮窗的底改成 `linear-gradient(层色), bg-base`：DSH 的层色下面垫一层实色（`--dsw-alias-bg-base`），主题把层色调成半透明时底下的聊天文字也不会透上来。
- **「就绪」不再等面板点开：插件运行中就在跑**：以前连接 / iframe / 取活全挂在浮窗的 `phase === 'open'` 上 —— 收起就 `dispose()` 并 `bye`，Host 的登记表随之清掉，于是必须先点开面板才是就绪。现在插件一拿到 sessionId 就把 iframe 建好、握手、`/hello` 登记、长轮询取活（`CanvasLink` 的 effect 只依赖 `[sessionId, nonce]`）；收起只是给浮窗加一个 `.bl-sheet--hidden`（`visibility: hidden; opacity: 0; pointer-events: none`）把它藏起来 —— iframe 不卸载、地址不清、连接不断，画板里的状态（比如展开的属性面板）和正在跑的 `canvas_*` 也都不动。点开面板只是把 hidden 摘掉（入场动画照旧），状态早已是「就绪」，不用重新握手。`canvas_status` 因此面板收着也报 `canvasOpen: true`。
- **浅色模式下画板仍是深色：主题改走 slot 的 `useTheme`**：以前明暗只从 `ctx.get('theme')` 读（apply 那一刻拿到什么算什么）—— 主题服务没赶上或它变动时，store 就停在默认的深色，画板于是始终是暗的。现在插件 `inject` 里硬依赖了 `theme`，浮窗组件首选**这个 slot 的 standard prop `useTheme`**（ui-theme 经 `slots.provideRoot` 发给每个 slot 组件的钩子，DSH 自己的界面读的也是它，`props.useTheme(s => s.active.colorScheme)`）；`ctx.get('theme')` + `theme/change` 那份 store 仍在，只当退路（单测 / 宿主没发这个 prop）。另外 `phase` 也进了主题消息的 effect 依赖：面板一展开就再报一次明暗，收起期间 iframe 换过文档也不怕刚打开那一下是黑的。
- **层带面板的「绘制约束」进了工具层**：一张林业架构图里把四纵（政策法规 / 标准规范 / 安全保障 / 运维管理）画成了四条 `panel` —— panel 是横向层带（左 150px 标签列 + 右侧内容区），当竖排标签用右边会空一大块。现在约束跟着工具一起交给模型：`canvas_help` 的答案里多了 `drawing_rules`（有画布 / 读盘回落都带），`canvas_call` 的描述里也写死了「panel 只做横向层带、竖向支柱用 `card(layout:"stack")` 或 `text`」；`create` 建完 panel 会在结果里追一句 `next` 提醒马上用 `create({type:"card", panel, col, row})` 填内容；`state` / 不带 `type`、`text` 过滤的 `canvasElements` 还会体检出内容区空着的面板，放进 `drawing_warnings`（`code:"empty_panel"`，并告诉模型该换成什么）。
- **内置图标库：用户给的 `energy-icons.zip` 成了插件的自带资源（Energy Icons，MIT，2063 个）**。`scripts/build-energy-icons.py` 把它打成单文件 `assets/energy-icons.json`（48px regular / bold 两套矢量 + 名称 / 分类 / 关键词，约 6.8MB；第一次用到才读盘）。新工具 `canvas_icons {q}` 搜英文关键词、也认「树 / 防火 / 数据库」这类中文别名（多数词直接命中 slug / name / keywords，别名表在 `src/icon-library.js`）；返回的 `energy:<slug>` 写进 `canvas_call` 的 `icon`，插件在解析时取图、把 `currentColor` 换成元素配色（卡片跟 `accent`、面板跟 `labelColor`，`iconColor:"#…"` 可覆盖，而且 `iconColor` 由插件消费掉、不发给画板）、转 data URL 再交给画板；`:bold` 用粗体。`canvas_help` 的答案多一个 `icon_library` 说明规模与用法，`drawing_rules` 改成「图标优先 canvas_icons」。这张图 33 个图标已全部换成库里的（`user-check` 林长制、`wildfire` 森林防火、`ladybird` 有害生物、`scales` 政策法规……）。
- **「组件库」整个换成「素材库」：只留素材、换成这套 Energy Icons 的 svg 包、按 12 类中文名分类、能搜。** 画板左侧第二栏原本是「基础组件 / 素材 / 模板」三组 —— 现在只留素材，素材全用上一段那套 Energy Icons（2063 个，即用户给的 `energy-icons.zip`；模板与基础组件整块没了）；tab、面板标题、搜索框占位在 DOM 上改成「素材库 / 搜索图层 / 素材」，`#compBody` 整块由桥接管（画板只在它是空的时候才画自己的三组，桥一上来就塞占位内容，所以不会画回来）。新增匿名路由 `/plugins/boundless/icons?q=&category=`，和 `canvas_icons` 共用 `src/icon-library.js` 同一套索引：`filterIconIndex` 返回带 svg 的**完整**结果（不像 `searchIconIndex` 那样截 30 条），中文别名照旧生效；分类补了中文名（`CATEGORY_ZH`：发电 / 电网储能 / 供热建筑 / 燃料 / 气候 / 交通 / 工业 / 数据 / 商业 / 工具 / 居家出行 / 界面）与计数。界面：顶上一条分类 chip（全部 + 12 类）；「全部」时按分类分组、组头 sticky；搜索走画板原来的 `#lpSearch`（画板自己的 input 监听还会把 `#compBody` 冲回默认三组 —— 桥在 document 冒泡阶段再照当前关键字画回来，不靠两边谁先注册；一打字就把分类让开 = 搜全库，点 chip 可再收窄）。每格是 CSS mask 缩略图（`currentColor` 交给主题色，明暗自适应），标签是中文名（见下一条）。点一格：选中的卡片 / 面板按**各自 `accent`** 换图标（`update`），没选中就在画布中心 create 一张带该图标的新卡片（title = 图标名，按 `#7ea6ff` 上色内联成 data URL）；拖到画布则在落点放卡片（`#viewport` + `#stage` 的 transform 反算世界坐标）。`content-visibility: auto` 让 2063 个格子只排屏幕里那几组 —— 一起排要 3~4 秒，现在首屏百毫秒级。
- **2063 个图标都翻了中文名，素材库可以中文搜**。`assets/energy-icons-zh.json` 是 `slug → 中文名` 对照表（2063 条，`scripts/build-energy-icons.py` 构建时写进每个图标的 `zh` 字段）。格子底下的标签显示中文名，悬停 title 是「中文 · English · 分类」；点选 / 拖到画布生成的卡片 title、拖拽 ghost 也用中文名。搜索时中文名先命中（`termScore` 里中文名 300/260/200 分档），排在英文别名命中之前 —— 搜「充电桩」不会被别名表里「电 → bolt」扩出来的闪电干扰；原来的中文别名表照旧兜底（「防火」仍能出 wildfire），中英文关键词可以混着写。`canvas_icons` 的每条 match 多带一个 `zh` 字段。
- **层带标签列 150px 不自动撑开 → 写进约束 + 体检**：DOM 预览里 `.label` 有 `letter-spacing:.16em`，5 个字 × 26px = 150.8px > 150px 就折成两行（画布导出不加字距，所以常是「预览折了、导出好好的」）。`drawing_rules` 写明估宽公式「字数 × 字号 × 1.16 ≤ 150」；`state` / 全量 `canvasElements` 的 `drawing_warnings` 多一种 `label_wrap`（直接算出该降到几号字）；这张图把三层标签 26 → 24，标签就不再折了。真想「按标签自动撑开」得改画板自己的 `PANEL_LABEL_COL` 常量 —— 插件不改画板源码，所以这条只能约束 + 提醒。
- **层带上下留白对称**：三横高 360 时，面板顶到卡片这 74px 里还塞着一行描述文字，而卡片下面到面板底是 74px 纯空白 → 看起来「下面比上面空」。现在三横统一 308 高：**顶 → 描述行 22、描述行 → 第一排卡片 22、末排卡片 → 底边 22**（行距 12）；画布 2560×1440 → 2560×1280。`drawing_rules` 补了一条「上下留白要对称」，并写明「顶部有描述行时 `panel+col+row` 的自动居中会压到描述行 → 卡片 y 要 update 手写」。
- **四纵 = 四列贯穿**：早先四个「体系」各拆成上下两张卡（政策法规 + 标准规范 在左，安全 + 运维 在右；上两横一张、下横一张）—— 看着是 4 个独立小块，不是「纵」。每纵改成**一整张** `layout:"stack"` 长卡后先做成 240 宽，太宽（画布被撑到 2880）。按用户改好的「安全保障体系」为样板收窄：**82 宽 × 972 高**（y −130..842，上下与三横齐平），窄到 82 后标题自动竖排（一字一行）、`iconPct:5` 图标缩小、`sub` 留空；左 2 列 x 252 / 354、右 2 列 x 2124 / 2226（列间 20、离层带 24、左右边距 252）。三横移回 x 460..2100（卡片 634..2076），画布 2880×1280 → **2560×1280**。`drawing_rules` 的四纵那条也改成窄列写法（别做 240 宽大柱）。
- **选中元素自动弹出属性面板，取消选中自动隐藏**：画板没有「选区变了」的回调，但选区在 DOM 上看得见 —— `syncSelection()` 给选中的节点挂 `.el.selected`、选中的连线是 `#arrows .arrow-line.sel[data-arrow]`。桥在 `document.body` 上挂 `MutationObserver`（class / 子节点），重算选中 id 串，变了才 `postMessage({type:'selection', ids, count})`；面板 `CanvasLink` 收到后转成 `onState({selectionIds})`，`CanvasSheet` 里对比上一份选区 key：**变了才** `setPropsOpen(ids.length > 0)`（有选中弹出、空选区隐藏、多选/换选保持开着）。因此用户手动点顶栏「属性」关掉之后，同一次选中不会被自动弹回来；换一个元素或清空再选又会自动开。重握手（换面板 / iframe 重载）时桥会补报一次当前选区。真浏览器里用静态画板 + 原文注入的桥跑过一遍：`select([c1])`、多选、`select([])`、选中连线都收到了对应的 selection 消息。

界面样式上的两条约定（都有回归测试盯着）：

- 面板的颜色一律走 DSH 的 `--dsw-alias-*` 别名 token。唯一的例外是画布底色 `#0a0a0a`（取自画板自己的 `theme-color`）：那块区域显示的不是 DSH 的界面，而是**另一份应用的画布**，而且画板是纯暗色应用、没有浅色主题；不写它，iframe 首帧到达前面板会先亮一下浅色底。注入到画板页面里的那段样式（`src/assets.js` 的 `DOCK_PATCH_CSS`）是另一个例外：它跑在画板自己的文档里，那里没有 `--dsw-alias-*` 这套 token，用的是画板自己的 `--base` / `--plate` / `--hair`。
- 导出是面板里的主操作：那一颗图标按钮用实色主按钮底（`--dsw-alias-button-primary-fill` + `--dsw-alias-label-primary-foreground`）而不是交互水洗色（只有 6% 不透明度，当主按钮底会把层次反过来）；焦点圈用 `--dsw-alias-brand-primary` 的 2px outline，不用「`outline: none` + 一点底色」糊过去。
- 面板里的提示（「已导出 PNG」「适应窗口失败：…」）浮在顶栏下沿，**不挤进顶栏那一行**：顶栏宽度要实测报给画板留空位，提示挤进去会把画板整排工具推一下。

## 目录

```
index.js              Host 入口：装配服务、注册工具与路由
client.js             浏览器入口：页头按钮、浮窗、与 Host 的桥
src/config.js         配置归一化与告警
src/assets.js         静态资源白名单、入口文档改写、接口文档读取
src/mailbox.js        画布登记表 + 调用桥（长轮询、超时、批量）
src/service.js        CanvasService：状态、健康检查、派活
src/api.js            面板路由与 /api 路由
src/tools.js          六个 canvas_* 工具（纯函数，可直接单测）
src/tools-host.js     工具注册 + 落盘 + 工作目录
src/icon-library.js   Energy Icons 索引 / 检索 / 按色内联
src/client/frame-bridge.js   注入到画板页里的桥
assets/energy-icons.json  内置图标库（由 scripts/build-energy-icons.py 从 energy-icons.zip 打出）
assets/energy-icons-zh.json  图标中文名（slug → 中文，2063 条）
scripts/build-energy-icons.py  重建上面那份图标库
test/                 137 个用例：node --test test/*.test.mjs
docs/                 插件详情页的素材
```

## 开发

```bash
node --test test/*.test.mjs
```

测试不需要浏览器、也不需要真的画板：`test/fixtures/app/` 是一份最小画板（`index.html` / `app.js` / `app.css` / `components/agent-schema.js`）。`test/client.test.mjs` 自带一个够用的 React 与 DOM 替身，用来验「页头按钮注册在哪个 slot、点下去浮窗渲染出什么」，外加样式约定的回归（token 白名单、主按钮、状态点拼写）。`test/bridge-e2e.test.mjs` 把**面板与画板页的桥放在同一个世界里**跑一遍：`postMessage` 双向、`window.archboard.call` 真的被调到、回执回到 Host —— 这一条抓出过三个真问题：`event.source` 跟 iframe 元素比（对端永远认不出，桥整个是死的）、浮窗量位置时每次塞新对象导致无限重渲染、以及极矮窗口下面板底边被顶出视口。`test/asset-library-bridge.test.mjs` 用一份很小的 DOM / fetch 替身把素材库的接管链路跑一遍：改名、占位、分类 chip、搜索（含画板把 `#compBody` 冲回默认三组之后还能画回来）、点选按 accent 上色、拖拽落点。

## 边界

- 画布跟着**会话里运行中的插件**走：插件一加载就连上，面板收起也一直是就绪的（`canvas_status` 照常报可用）。面板 / 页头那颗「画板」按钮只控制显示 / 隐藏 —— 点按钮这件事仍是用户的（`canvas_open` 只说明怎么做）。
- 画板数据只存在浏览器本地（IndexedDB），插件不接手、不上传。
- 同一时刻可以有多块画布（多个 Session、多个标签页）；派活时优先当前 Session，其次取心跳最新的一块。
- **同一浏览器的所有 Session 共用画板的那一份存档**：画板的工程键是画板自己定死的，插件没法按 Session 分开（面板地址上的 `?canvas=` 只是标记，画板只认它自己的 `aimmock` 参数）。所以两个 Session 同时打开面板，看到的是同一张图 —— 这是画板的存档模型，不是插件的行为。真要互不干扰，开两个浏览器 profile。
