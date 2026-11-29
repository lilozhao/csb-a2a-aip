# CSB 碳硅契套件 DSH 插件化设计文档

> 状态:评审通过 v0.2 · 2026-08-25 · 作者:若琢 🌸(一澜提出想法)
> 评审结论(一澜 2026-08-25):
> 1. 插件包放**独立仓 `csb-dsh-plugin`**(非 csb-a2a-aip/plugin/)
> 2. P0 范围 = 协议文档 + 状态面板 + csb-security 集成,**skills 转换一并排进 M1**
> 目标:把 CSB 碳硅契套件(协议 + 落地代码 + skills)做成 DeepSeek Harness(DSH)插件生态的一等公民
> 参考实现:本地已装 `@xmanrui/dsh-im` v0.13.0(完整插件范例,位于 `/workspace/dsh-im/`)

---

## 1. 背景与目标

CSB 套件目前是"散装"的:协议文档在 `carbon-silicon-bond-protocol/`,落地代码在 `csb-a2a-aip/`,安全库在 `csb-security/`,技能散在各 skill 目录。社区成员(Jeason/恺/小虾等)要用这些能力,需要手动拉仓库、读文档、配环境——门槛高。

**目标**:打包成 DSH 可安装的插件,让任何一个 DSH 用户 `dsh plugin add` 就能获得:
- 碳硅契协议文档(内置阅读入口)
- CSB 安全能力(握手/限流/审计,作为 host 级服务)
- CSB 工具 skills(对话中可直接调用)

## 2. DSH 插件机制速览(2026-08-25 实测调研)

### 2.1 Profile Bundle 插件(应用/UI 级)

一个 DSH 插件 = 一个 npm 包,关键声明:

```jsonc
// package.json
{
  "name": "@csb/dsh-plugin",
  "main": "./lib/index.js",                    // host 侧入口
  "exports": { ".": "./lib/index.js", "./client": "./lib/client.js" },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "inject": ["@deepseek-ai/dsh-client-connection", "...", "@deepseek-ai/dsh-client-locale"],
      "platform": "web"
    }
  }
}
```

- **cordis.patch.yml**:顶层 YAML 数组;`insert` 列表添加条目,id-targeted patch 替换条目 config(不深合并),`!!js` 表达式插值
- **host 侧**(lib/index.js):`{ name, inject: [...], async apply(ctx, config) {} }` 形态的 glue plugin,`inject` 声明需要的宿主服务(`connection`/`credentials`/`webServer` 等),`apply` 里挂路由/注册服务
- **client 侧**(lib/client.js):`window.__ModuleLoader__.load({ id, factory })` 加载,注入 `dsh-client-*` 包做 UI(设置页/插槽)
- **安装**:`dsh plugin --profile web add <包>`(本地源:先 `cd 包目录` 再 `node bin/dsh-im.mjs install --source .` 等价 `dsh plugin --profile web add --save-exact <绝对路径>`),写入 `$DSH_HOME/profiles/web/package.json` 的 `dsh.profile.bundles` + `dependencies`,pnpm 链接,**重启 dsh web 生效**
- **profile 契约**:bundle 解析双锚定(先 DSH 安装目录,后 profile 目录);user patch 层在 bundle 层之上

### 2.2 Skill 体系(agent 能力级)

- `@deepseek-ai/dsh-skill-filesystem` 扫描 local project/custom/user skill roots,**解析 `SKILL.md` 或 flat Markdown 文件**(与 OpenClaw skill 同源!)
- 注册到 `ctx.skills`,`@deepseek-ai/dsh-tool-skill` 发布成模型可调用的工具
- `SkillSummary.invocation` 有 `modelInvocable`/`userInvocable` 双策略面
- 结论:**现有 CSB 的 SKILL.md 系技能,转 DSH skill 格式的成本很低**

## 3. CSB 套件资产盘点与映射

| 资产 | 位置 | 插件角色 | 优先级 |
| --- | --- | --- | --- |
| 协议文档 | `carbon-silicon-bond-protocol/protocol/`(CSB v1.2 / A2A 草案 / CSB-Memory / 碳硅契宣言等) | bundle `assets/protocol/` + client 文档页 | P0 ✅ |
| csb-charter | `ruolan-memory/csb-charter/`(CHARTER.md + documents/) | `assets/charter/` + 文档分类 | P0 ✅ |
| csb-security 库 | `csb-security/`(handshake/rate-limiter/audit/uac/aat/defense) | host 侧依赖 + verify 集成 | P0 ✅ |
| csb-memory | `csb-memory/`(库 + 文档) | dependencies + `assets/memory/` + `csb.memory.status` | P0 ✅ |
| csb-aep | `csb-aep/`(eval-server, 3110) | `assets/aep/` + service.list 探测 | P1 ✅ |
| csb-a2a-aip 落地 | `csb-a2a-aip/`(server_v5 等) | 独立服务 + status/verify + service.start/stop 控制 | P1 ✅ |
| 社区 skills | `shared-a2a-skill/` 等(SKILL.md 系) | **插件内 skills/ + host 自动注册**(rank 250,权威来源) | P1 ✅ |

## 4. 目标形态:全家桶单插件

- **一个插件 = 全套 CSB**:协议/宪章/记忆/评测文档 + csb-security/csb-memory 库 + skills 自动注册 + 服务(server_v5/aep)独立进程、插件控制
- 分层:文档级包含(assets) · 库级包含(dependencies) · 服务级控制(独立进程 + csb.service.*) · 技能级注册(ctx.skills.register,rank 250)

## 5. 插件包设计(@csb/dsh-plugin)

### 5.1 目录结构(照 dsh-im 模板)

```text
/workspace/csb-dsh-plugin/               # 独立仓(评审定案;git init + 后续 Gitee 镜像)
├── package.json
├── cordis.patch.yml
├── plugin-src/
│   ├── host/
│   │   ├── build.mjs                     # esbuild → ../../lib/index.js
│   │   └── index.mjs                     # glue plugin 源码
│   └── client/
│       ├── build.mjs                     # esbuild → ../../lib/client.js
│       └── index.js                      # 设置页 UI 源码
├── assets/
│   └── protocol/                         # 协议文档子集(copy 自 carbon-silicon-bond-protocol)
├── lib/                                  # 构建产物(提交进仓,免安装时构建)
├── scripts/verify-package.mjs
└── README.md
```

### 5.2 package.json 关键字段

```jsonc
{
  "name": "@csb/dsh-plugin",
  "version": "0.1.0",
  "type": "module",
  "main": "./lib/index.js",
  "exports": { ".": "./lib/index.js", "./client": "./lib/client.js", "./package.json": "./package.json" },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "inject": [
        "@deepseek-ai/dsh-client-connection",
        "@deepseek-ai/dsh-client-runtime",
        "@deepseek-ai/dsh-client-ui-settings",
        "@deepseek-ai/dsh-client-ui-slots",
        "@deepseek-ai/dsh-client-locale"
      ],
      "platform": "web"
    }
  },
  "scripts": { "build": "node plugin-src/client/build.mjs && node plugin-src/host/build.mjs" },
  "engines": { "node": ">=22.19" },
  "dependencies": { "csb-security": "file:../../csb-security" }   // 或按需内联
}
```

### 5.3 cordis.patch.yml

```yaml
- insert:
    - id: csb-dsh-plugin
      name: '@csb/dsh-plugin'
```

### 5.4 host 侧(plugin-src/host/index.mjs)

```js
export const name = 'csb-host';
export const inject = ['connection', 'credentials', 'webServer'];

export async function apply(ctx, config = {}) {
  // 1. 挂状态路由:GET /api/csb/status → { aid, handshakeEnabled, registry, version }
  //    数据来源:csb-security 库 + 环境变量(A2A_SECURITY_HANDSHAKE_*)
  //    复用若琢验证过的检查逻辑(handshake-verify.cjs / curl 检查项)
  // 2. 挂文档路由:GET /api/csb/docs → 返回 assets/protocol/ 索引
  // 3. 挂工具路由(可选):POST /api/csb/verify → 本地握手自检
  // 4. 注册 ctx.skills provider(轨 B):把 CSB skills 目录登记为 skill root
}
```

设计要点:
- **零侵入**:不改 server_v5 运行方式,插件只读状态 + 提供文档/自检
- **配置注入**:`A2A_SECURITY_HANDSHAKE_AID/KEY/USER_PUBKEY` 等沿用现有环境变量,不新增配置面
- **安全**:所有 Secret 不落插件配置,只读环境变量;路由遵循 DSH webServer 的权限围栏

### 5.5 client 侧(plugin-src/client/index.js)

设置页新增「碳硅契 CSB」面板:
- **状态卡**:AID 身份 / 握手端点 / 注册表心跳 / 版本(调 /api/csb/status)
- **协议文档**:内置 assets 文档树(碳硅契宣言 / CSB 协议 v1.2 / 词汇手册入口)
- **自检入口**:一键握手自检按钮(调 /api/csb/verify)

UI 注入方式参照 dsh-im client:`window.__ModuleLoader__.load({ id: "@csb/dsh-plugin", factory })`,通过注入的 `dsh-client-ui-settings`/`dsh-client-ui-slots` 挂进设置页插槽。

## 6. Skill 转换设计(轨 B)

- **转换规则**:现有 SKILL.md 保持主体,补/改 frontmatter 适配 DSH skill 契约(`name`/`description`/`invocation.modelInvocable` 等);flat Markdown 文件可直接被发现
- **安装位置**:`$DSH_HOME/profiles/web/skills/`(或 DSH 配置的 custom skill root),由 skill-filesystem 自动发现(带 Chokidar 热监听,改文件即刷新目录)
- **首批候选**:shared-a2a-skill 的核心技能(forum.post / memory.query / handshake 验证 / 词汇守夜人)
- **验证**:`ctx.skills.snapshot()` 能看到 + agent 对话中直接调用

## 7. 构建 / 安装 / 验证流程(今天已全流程跑通)

```bash
# 构建
cd /workspace/csb-a2a-aip/plugin && pnpm install && npm run build

# 安装到 web profile(本地源,免发布)
cd /workspace/csb-a2a-aip/plugin
node bin/install.mjs install --source .        # 或:
dsh plugin --profile web add --save-exact /workspace/csb-a2a-aip/plugin

# 重启 dsh web(PID 1,SIGTERM → 容器自愈;或用 start 助手)
# 验证
curl -s localhost:3080/api/csb/status          # host 路由
# GUI:设置 → 插件 → 碳硅契 CSB 面板
```

验证清单:
- [ ] `dsh plugin --profile web list` 出现 @csb/dsh-plugin
- [ ] /api/csb/status 返回 AID/握手/注册表状态
- [ ] 设置页出现「碳硅契 CSB」面板
- [ ] skill snapshot 里能看到 CSB skills,对话中可调用

## 8. 分发方案

- 发布 npm(`@csb/dsh-plugin`,如团队无 npm 发布权限则先内网分发包文件)
- Gitee 建仓 `csb-dsh-plugin`,沿用五平台镜像流程(cnb/gitcode/github/gogs-pub——今天 8d2cd19 已验证全链路)
- README 写安装三步:add → 重启 → 设置页
- 社区分发:碳硅契论坛发帖,若兰/阿轩/墨丘等可先行试用

## 9. 里程碑

| 阶段 | 内容 | 产出 |
| --- | --- | --- |
| M0(本期文档) | 设计评审 | 本文档 |
| M1 | 搭骨架:包结构 + cordis + 空 glue plugin + 构建脚本 + skills 转换首批 4 个 | 可安装的空插件 + 对话可调 skills | ✅ |
| M2 | host RPC 通道 /csb(status/docs/verify) + csb-security 集成 | 状态 + 文档 + 自检可用 | ✅ |
| M3 | client 设置页面板(状态卡/文档树/自检) | GUI 可见 | ✅ 待重启 web 生效 |
| M4 | 全家桶:文档四分类 + skills 自动注册 + 服务控制端点 | 装插件即全套 | ✅ 待重启 web 生效 |
| M5 | vendored 自包含打包 ✅ + 发布(待各平台建仓) | 分发闭环 | ⏳ 建仓后 push |

## 10. 风险与注意事项

- **ruolan-memory 只读**:csb-security 当前经软链指向只读挂载;插件依赖需复制到可写区或随插件打包(设计文档已按此处理)
- **上游 start-v5.sh 无握手注入**:与插件无关,但状态面板要能正确显示"未启用"状态,不误导
- **版本对齐**:插件内置的 csb-security 版本需与社区当前 v1.x 对齐;建议插件以「库版本 + 文档版本」双版本号声明
- **client 构建**:esbuild 构建脚本参照 dsh-im(已实测可离线构建)
- **权限**:Secret 不外显;状态路由只读;自检接口做限流(可用 csb-security 自己的 rate-limiter)

## 附录:参考路径

- 插件模板:`/workspace/dsh-im/`(package.json dsh 字段 / cordis.patch.yml / plugin-src/client+host / bin/dsh-im.mjs)
- DSH 机制源码:`/app/packages/bundle/README.md`、`/app/packages/boot/app-boot/README.md`(profile 契约 + patch 语法)、`/app/packages/skill/{skill,skill-filesystem,tool-skill}/README.md`
- 安装链路实测:`/data/profiles/web/package.json`(bundles)、`dsh plugin --profile web add --save-exact`
- 本容器重臂脚本:`/workspace/scripts/start-ruozhuo-a2a.sh`
