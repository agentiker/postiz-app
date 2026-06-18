# Postiz 渠道认证接入技术文档

> 受众：需要**理解、维护或新增 channel** 的开发者。
> 范围：仅覆盖「认证接入」——即把一个社交账号连接到 Postiz 的全过程（OAuth 授权、令牌换取、落库、刷新）。发布（`post`/`comment`）与分析（`analytics`）只在必要处一笔带过。

本目录是 Postiz 渠道认证接入的开发文档。先读本篇理解所有平台共用的**接入框架**，再按需查阅各平台细节。

## 文档导航

| 文件 | 平台 | 认证类型 | 关键特征 |
|------|------|---------|---------|
| [`README.md`](./README.md) | 通用框架 | — | 接口契约、两阶段流程、令牌存储、错误模型 |
| [`x.md`](./x.md) | X (Twitter) | OAuth **1.0a** | 三脚验证、手写 HMAC-SHA1 签名、token 存为 `key:secret` |
| [`facebook.md`](./facebook.md) | Facebook Page | OAuth 2.0 + **两步** | 先授权用户，再选 Page；落库的是 Page Token |
| [`linkedin.md`](./linkedin.md) | LinkedIn / LinkedIn Page | OAuth 2.0 | `oneTimeToken` + `refreshWait`；个人号与公司页两个 provider |
| [`reddit.md`](./reddit.md) | Reddit | OAuth 2.0 | `duration=permanent`、Basic Auth 换 token、强校验 scope |

---

## 1. 整体架构

Postiz 接入渠道采用**策略 / 插件模式**：每个平台是一个独立的 provider 类，统一实现 `SocialProvider` 接口、继承 `SocialAbstract` 基类，注册到一个数组里。框架其余部分只通过 `identifier` 字符串查找 provider，从不写 `if (platform === 'x')` 这样的分支。

```
libraries/nestjs-libraries/src/integrations/
├── social.abstract.ts                      # 抽象基类：fetch 重试、错误处理、scope 校验
├── integration.manager.ts                  # 注册表 + 查询服务
├── tool.decorator.ts                        # @Tool 装饰器
└── social/
    ├── social.integrations.interface.ts    # 统一契约 SocialProvider
    ├── x.provider.ts                         # 一个平台一个文件
    ├── facebook.provider.ts
    ├── linkedin.provider.ts
    ├── linkedin.page.provider.ts
    └── reddit.provider.ts
```

三个核心角色：

- **契约** `SocialProvider`（`social/social.integrations.interface.ts:138`）：每个 provider 必须实现的接口，由认证子接口 `IAuthenticator` + 发布子接口 `ISocialMediaIntegration` + 一组元数据字段组成。
- **基类** `SocialAbstract`（`social.abstract.ts:49`）：所有 provider 共享的 HTTP/错误/scope 能力。
- **注册表** `IntegrationManager`（`integration.manager.ts:77`）：`@Injectable` 服务，封装对 `socialIntegrationList`（`integration.manager.ts:40`）的查询。新增平台时，**在该数组里 `new XxxProvider()` 是唯一的注册动作**。

```ts
// integration.manager.ts:40
export const socialIntegrationList: Array<SocialAbstract & SocialProvider> = [
  new XProvider(),
  new LinkedinProvider(),
  new LinkedinPageProvider(),
  new RedditProvider(),
  new FacebookProvider(),
  // ... 共 30+ 个
];
```

控制器通过 `getSocialIntegration(identifier)` 拿到对应 provider 实例：

```ts
// integration.manager.ts:170
getSocialIntegration(integration: string): SocialProvider {
  return socialIntegrationList.find((i) => i.identifier === integration)!;
}
```

---

## 2. 接口契约速查

认证相关的方法定义在 `IAuthenticator`（`social/social.integrations.interface.ts:8`），核心是三个方法：

| 方法 | 触发时机 | 作用 |
|------|---------|------|
| `generateAuthUrl(clientInfo?)` | 用户点「连接」 | 生成平台授权 URL，返回 `{ url, codeVerifier, state }` |
| `authenticate(params, clientInfo?)` | 平台 OAuth 回调 | 用 `code` 换 token、拉取用户信息，返回 `AuthTokenDetails` 或错误字符串 |
| `refreshToken(refreshToken)` | 令牌即将过期 | 用 refresh_token 换新的 access_token |

可选方法：`reConnect`（重连指定账号）、`analytics` / `postAnalytics`、`changeNickname`、`changeProfilePicture`、`mention`、`fetchPageInformation`（两步式拉取页面）。

### `AuthTokenDetails` 返回结构

`authenticate` 成功时返回该结构（`social/social.integrations.interface.ts:66`）：

```ts
type AuthTokenDetails = {
  id: string;            // 平台侧账号唯一 ID —— 落库后作为 internalId
  name: string;          // 显示名
  accessToken: string;   // 访问令牌（不同平台格式不同，见各篇）
  refreshToken?: string; // 刷新令牌（无则留空）
  expiresIn?: number;    // 有效期（秒）
  picture?: string;      // 头像 URL
  username: string;      // 用户名 / handle
  error?: string;        // 见下方约定
  additionalSettings?: {...}[]; // 连接后额外要用户确认的设置（如 X 的「是否 Premium」）
};
```

> **错误约定**：`authenticate` 返回 `string` 类型即表示失败，字符串是错误信息（如 dev.to 的 `'Invalid credentials'`）。返回对象才是成功。控制器据此判断（`no.auth.integrations.controller.ts:118`）。scope 不足则抛 `NotEnoughScopes`。

---

## 3. 接入两阶段流程

一次完整的「连接账号」横跨两个 HTTP 端点、两个控制器。中间状态用 **Redis** 以 `state` 为键暂存（1 小时过期）。

```
┌─────────┐   ① GET /integrations/social/:integration         ┌──────────┐
│ 前端     │ ─────────────────────────────────────────────────▶│ backend  │
│         │                                  generateAuthUrl() │ (需登录) │
│         │ ◀───────────────── { url } ────────────────────────│          │
│         │                                                     └──────────┘
│         │   浏览器跳转到平台授权页，用户同意                          │ Redis: state→{org,codeVerifier,...}
│         │                                                          │
│         │   平台回调 {FRONTEND_URL}/integrations/social/:id?code&state
│         │                                                          ▼
│         │   ② POST /integrations/social-connect/:integration  ┌──────────┐
│         │ ─────────────────────────────────────────────────▶│ backend  │
│         │                          authenticate() + 落库      │ (免登录) │
│         │ ◀──────────── { 渠道信息, pages? } ─────────────────│          │
└─────────┘                                                     └──────────┘
```

### 阶段一：发起授权 — `GET /integrations/social/:integration`

源码 `apps/backend/src/api/routes/integrations.controller.ts:192`。

```ts
const integrationProvider = this._integrationManager.getSocialIntegration(integration);

// 自建实例类（如 Mastodon）需要先用 externalUrl 注册 app
const getExternalUrl = integrationProvider.externalUrl
  ? { ...(await integrationProvider.externalUrl(externalUrl)), instanceUrl: externalUrl }
  : undefined;

const { codeVerifier, state, url } =
  await integrationProvider.generateAuthUrl(getExternalUrl);

// 以 state 为键，把后续 authenticate 需要的上下文存进 Redis（1 小时）
await ioRedis.set(`organization:${state}`, org.id, 'EX', 3600);
await ioRedis.set(`login:${state}`, codeVerifier, 'EX', 3600);
await ioRedis.set(`external:${state}`, JSON.stringify(getExternalUrl), 'EX', 3600);
if (refresh)  await ioRedis.set(`refresh:${state}`, refresh, 'EX', 3600);   // 重连场景

return { url }; // 前端拿到 url 后跳转
```

要点：
- `state` 是 CSRF 防护，也是 Redis 上下文的键；回调时凭它取回。
- `codeVerifier` 的用途因平台而异：标准 OAuth2 PKCE 用作校验值；X(OAuth1) 用它存 `oauth_token:oauth_token_secret`；纯 API Key 平台只是占位随机串。
- `refresh`（重连模式）会额外存一个 `refresh:${state}`，要求回调换回来的账号 ID 必须和被重连的账号一致。

### 阶段二：回调落库 — `POST /integrations/social-connect/:integration`

源码 `apps/backend/src/api/routes/no.auth.integrations.controller.ts:42`。该端点**免登录**（OAuth 回调由浏览器从平台带 `code` 跳回，无 Postiz 会话），靠 Redis 里的 `state` 还原身份。

```ts
// 1. 用 state 从 Redis 取回上下文（customFields 类如 dev.to 不走 Redis）
const getCodeVerifier = integrationProvider.customFields
  ? 'none' : await ioRedis.get(`login:${body.state}`);
const organization = await ioRedis.get(`organization:${body.state}`);

// 2. 调 provider.authenticate 换 token
const auth = await integrationProvider.authenticate(
  { code: body.code, codeVerifier: getCodeVerifier, refresh: body.refresh },
  details ? JSON.parse(details) : undefined
);
if (typeof auth === 'string') throw new NotEnoughScopes(auth); // 字符串=错误

// 3. 重连场景：校验账号一致
if (refresh && String(auth.id) !== String(refresh))
  throw new NotEnoughScopes('Please refresh the channel that needs to be refreshed');

// 4. 三层落库（Controller → Service → Repository），令牌加密存储
const createUpdate = await this._integrationService.createOrUpdateIntegration(
  additionalSettings, !!integrationProvider.oneTimeToken, org.id, validName.trim(),
  picture, 'social', String(id), integration, accessToken, refreshToken, expiresIn,
  username, refresh ? false : integrationProvider.isBetweenSteps, body.refresh,
  +body.timezone, /* 加密载荷见下 */
);

// 5. 启动令牌自动刷新工作流（Temporal）
this._refreshIntegrationService.startRefreshWorkflow(org.id, createUpdate.id, integrationProvider);

// 6. 两步式 provider：再拉一次可发布的页面/组织，返回给前端供二次选择
if (integrationProvider.isBetweenSteps && !refresh) {
  const fetchMethod = 'pages' in integrationProvider ? 'pages'
    : 'companies' in integrationProvider ? 'companies' : null;
  if (fetchMethod) pages = await integrationProvider[fetchMethod](accessToken);
}
return { ...createUpdate, pages };
```

### 阶段二·补：两步式的第二步 — `POST /integrations/public/provider/:id/connect`

仅 `isBetweenSteps=true` 的平台（Facebook、LinkedIn Page）需要。用户在前端从上一步返回的 `pages` 里选定一个页面后调用，源码 `no.auth.integrations.controller.ts:309`，最终落到 `integration.service.ts:284` 的 `saveProviderPage`，把选中页面的 **Page Token** 写入对应渠道。详见 [`facebook.md`](./facebook.md)。

---

## 4. 令牌的加密存储与自动刷新

### 加密落库

`createOrUpdateIntegration` 的最后一个参数是**加密后的附加载荷**，按 provider 类型不同（`no.auth.integrations.controller.ts:229`）：

```ts
details
  ? AuthService.fixedEncryption(details)                                   // 自建实例 client 信息
  : integrationProvider.customFields
  ? AuthService.fixedEncryption(Buffer.from(body.code,'base64').toString())// API Key 类
  : integrationProvider.isChromeExtension
  ? AuthService.signJWT(JSON.parse(Buffer.from(body.code,'base64').toString())) // 扩展 cookie
  : undefined
```

`accessToken` / `refreshToken` 本身由仓储层加密后写入数据库。本文 4 个平台均不依赖上述附加载荷（X/FB/LinkedIn/Reddit 都是标准 OAuth，`details`/`customFields` 均为空）。

### 自动刷新

落库后立即 `startRefreshWorkflow`（`refresh.integration.service.ts`），由 Temporal 在令牌临近 `expiresIn` 时调用 provider 的 `refreshToken()`，换新令牌后再次 `createOrUpdateIntegration`。两个相关元数据标志：

- `refreshWait`：刷新时是否需要等待（LinkedIn 用）。
- `oneTimeToken`：令牌为一次性，刷新策略不同（LinkedIn 用）。

各平台是否实现真正的刷新逻辑见各篇——例如 X(OAuth1) 与 Facebook（长效 Page Token）的 `refreshToken` 是**空实现**，靠重连而非刷新。

---

## 5. 关键元数据标志

provider 上的元数据字段决定了框架对它的处理方式（接口定义见 `social/social.integrations.interface.ts:138`）：

| 标志 | 类型 | 含义 | 本文用到的平台 |
|------|------|------|--------------|
| `identifier` | string | 全局唯一键（`'x'`/`'facebook'`…），所有查找的依据 | 全部 |
| `name` | string | 前端显示名 | 全部 |
| `scopes` | string[] | OAuth 权限清单，`authenticate` 内用 `checkScopes` 校验 | FB / LinkedIn / Reddit |
| `editor` | `'none'\|'normal'\|'markdown'\|'html'` | 正文编辑器类型，影响发布时的 HTML 处理 | 全部为 `normal` |
| `isBetweenSteps` | boolean | 两步认证：授权后还需选页面/组织 | **Facebook**、**LinkedIn Page** |
| `oneTimeToken` | boolean | 令牌一次性，影响刷新与落库 | **LinkedIn** |
| `refreshWait` | boolean | 刷新时需等待 | **LinkedIn** |
| `maxConcurrentJob` | number | 该平台并发任务上限（基类默认 1） | X=1 / Reddit=1 / LinkedIn=2 / FB=100 |
| `customFields()` | fn | 返回需用户手填的字段（API Key 类），改变接入流程 | 本文均无 |
| `externalUrl()` | fn | 自建实例先注册 app（Mastodon 类） | 本文均无 |
| `isWeb3` / `isChromeExtension` | boolean | Web3 / 浏览器扩展类接入 | 本文均无 |

---

## 6. `SocialAbstract` 的 HTTP 与错误模型

所有 provider 的网络请求应走基类的 `this.fetch()`（`social.abstract.ts:101`）而非裸 `fetch`，以获得统一的重试与错误归一化。

### 自动重试与错误归一

```ts
// social.abstract.ts:101 —— 简化逻辑
async fetch(url, options, identifier='', totalRetries=0) {
  const request = await fetch(url, options);
  if (request.status === 200 || request.status === 201) return request;
  if (totalRetries > 2) throw new BadBody(identifier, ...);

  const json = await request.text();
  const handleError = this.handleErrors(json, request.status); // 子类实现

  // 429 / 500 / 限流 → 等 5 秒重试
  if (request.status === 429 || (request.status === 500 && !handleError)
      || json.includes('rate_limit_exceeded') || json.includes('Rate limit')) {
    await timer(5000); return this.fetch(url, options, identifier, totalRetries + 1);
  }
  if (handleError?.type === 'retry') { await timer(5000); return this.fetch(...); }

  // 401 或子类判定需刷新 → 抛 RefreshToken（触发重新认证/刷新）
  if ((request.status === 401 && (handleError?.type === 'refresh-token' || !handleError))
      || handleError?.type === 'refresh-token')
    throw new RefreshToken(identifier, json, options.body!, handleError?.value);

  throw new BadBody(identifier, json, options.body!, handleError?.value || '');
}
```

### `handleErrors`：平台错误码 → 统一类型

每个 provider 可 override `handleErrors(body, status)`，把平台特定的错误信息映射成三种统一类型：

- `'refresh-token'`：令牌失效，需重新认证 →（在发布链路里）抛 `RefreshToken`。
- `'bad-body'`：内容/请求问题，不可重试 → 抛 `BadBody`，带用户友好提示。
- `'retry'`：临时问题，等 5 秒重试。

各平台的具体错误码映射见对应篇章（Facebook 的 Graph API 错误码最多）。

### scope 校验

`checkScopes(required, got)`（`social.abstract.ts:175`）：把平台返回的已授权 scope 与 `this.scopes` 比对，缺任意一个就抛 `NotEnoughScopes`。Reddit、LinkedIn、Facebook 都在 `authenticate` 里调用它，确保用户授权了全部必要权限后才落库。

---

## 7. 新增一个 channel 的最小步骤

1. 在 `social/` 下新建 `xxx.provider.ts`，`class XxxProvider extends SocialAbstract implements SocialProvider`。
2. 填元数据：`identifier`、`name`、`editor`、`scopes`、`maxLength()` 等。
3. 实现三个认证方法：`generateAuthUrl`、`authenticate`、`refreshToken`（发布相关 `post` 不在本文范围）。
4. 在 `integration.manager.ts:40` 的 `socialIntegrationList` 里 `new XxxProvider()`。
5. 如需两步认证，设 `isBetweenSteps=true` 并实现 `pages()` 或 `companies()` + `fetchPageInformation()`。
6. 平台侧：在该平台开发者后台建 App，把回调 URL 配成 `{FRONTEND_URL}/integrations/social/<identifier>`，申请所需 scope，把 client_id/secret 填进环境变量。

> 整个系统对「加一个平台」的代码侵入仅一行注册 + 一个 provider 文件，其余全靠接口契约 + 元数据驱动。

接下来请按需查阅各平台细节文档。
