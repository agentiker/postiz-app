# LinkedIn / LinkedIn Page 认证接入

> 源码：`libraries/nestjs-libraries/src/integrations/social/linkedin.provider.ts`
> 公司页变体：`linkedin.page.provider.ts`
> 认证类型：**OAuth 2.0**（带 refresh_token），元数据 `oneTimeToken = true`、`refreshWait = true`。
> 先读 [`README.md`](./README.md) 了解通用两阶段流程。

LinkedIn 在 Postiz 里是**两个 provider**：

- `linkedin`（个人号，`LinkedinProvider`）：发布到个人时间线，**非**两步式。
- `linkedin-page`（公司页，`LinkedinPageProvider extends LinkedinProvider`，`linkedin.page.provider.ts:19`）：发布到公司主页，`isBetweenSteps = true`，多一步选公司。

两者**共用同一套 OAuth 流程与同一组 scope、同一对环境变量**，只在 `identifier`、`isBetweenSteps` 和是否需要选公司上不同。本篇以个人号为主，公司页差异单列第 5 节。

## 1. 平台端准备

1. 在 [LinkedIn Developer Portal](https://www.linkedin.com/developers/) 创建一个 App，并关联一个公司主页（即便只发个人号，建 App 也需要一个公司页）。
2. 添加产品：**Sign In with LinkedIn using OpenID Connect**（提供 `openid/profile`）+ **Share on LinkedIn** / **Advertising API**（提供组织相关 scope）。
3. 配置 Authorized redirect URL：
   ```
   {FRONTEND_URL}/integrations/social/linkedin        # 个人号
   {FRONTEND_URL}/integrations/social/linkedin-page   # 公司页
   ```
4. 拿到 **Client ID** 和 **Client Secret**。

### 所需 scope（`linkedin.provider.ts:28`，公司页同）

```ts
scopes = [
  'openid',                  // OpenID Connect
  'profile',                 // 基本档案
  'w_member_social',         // 个人发帖
  'r_basicprofile',          // 读基本档案
  'rw_organization_admin',   // 管理组织
  'w_organization_social',   // 组织发帖
  'r_organization_social',   // 读组织内容
];
```

`authenticate` 会用 `checkScopes` 校验授权返回的 `scope` 是否覆盖全部。

## 2. 环境变量

| 变量 | 必填 | 说明 |
|------|------|------|
| `LINKEDIN_CLIENT_ID` | 是 | App 的 Client ID |
| `LINKEDIN_CLIENT_SECRET` | 是 | App 的 Client Secret |
| `FRONTEND_URL` | 是 | 回调 URL 基址 |

个人号与公司页共用这一对变量。

## 3. `generateAuthUrl` —— 标准 OAuth2 + `prompt=none`

```ts
// linkedin.provider.ts:117
async generateAuthUrl() {
  const state = makeId(6);
  const codeVerifier = makeId(30);
  const url = `https://www.linkedin.com/oauth/v2/authorization?response_type=code&client_id=${
    process.env.LINKEDIN_CLIENT_ID
  }&prompt=none&redirect_uri=${encodeURIComponent(
    `${process.env.FRONTEND_URL}/integrations/social/linkedin`
  )}&state=${state}&scope=${encodeURIComponent(this.scopes.join(' '))}`;
  return { url, codeVerifier, state };
}
```

要点：
- scope 用**空格**分隔（标准 OAuth2）。
- `prompt=none`：若用户已登录且已授权，跳过同意页直接回调，体验更顺。
- `codeVerifier` 为占位随机串（LinkedIn 服务端用 client_secret 而非 PKCE）。
- 公司页 provider 继承本方法，但回调路径由其 `identifier='linkedin-page'` 决定为 `.../social/linkedin-page`。

## 4. `authenticate` —— 换 token + 双接口拉身份

```ts
// linkedin.provider.ts:132
async authenticate(params: { code: string; codeVerifier: string; refresh?: string }) {
  // ① code 换 token（表单 POST）
  const body = new URLSearchParams();
  body.append('grant_type', 'authorization_code');
  body.append('code', params.code);
  body.append('redirect_uri',
    `${process.env.FRONTEND_URL}/integrations/social/linkedin${params.refresh ? `?refresh=${params.refresh}` : ''}`);
  body.append('client_id', process.env.LINKEDIN_CLIENT_ID!);
  body.append('client_secret', process.env.LINKEDIN_CLIENT_SECRET!);

  const { access_token: accessToken, expires_in: expiresIn, refresh_token: refreshToken, scope } =
    await (await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })).json();

  this.checkScopes(this.scopes, scope);  // 强校验授权范围

  // ② OpenID userinfo 拿 id/name/picture
  const { name, sub: id, picture } = await (await fetch(
    'https://api.linkedin.com/v2/userinfo',
    { headers: { Authorization: `Bearer ${accessToken}` } }
  )).json();

  // ③ /v2/me 拿 vanityName 作为 username
  const { vanityName } = await (await fetch(
    'https://api.linkedin.com/v2/me',
    { headers: { Authorization: `Bearer ${accessToken}` } }
  )).json();

  return { id, accessToken, refreshToken, expiresIn, name, picture, username: vanityName };
}
```

要点：
- **token 兑换是表单 POST**（`application/x-www-form-urlencoded`），client_id/secret 放在 body 里。
- **两次身份查询**：`/v2/userinfo`（OpenID Connect，返回 `sub` 作为账号 ID）+ `/v2/me`（返回 `vanityName` 作为 username）。
- LinkedIn **返回真正的 `refresh_token`**——这是它与 X/Facebook 最大的区别，支持自动刷新（见第 6 节）。

## 5. 公司页差异（`linkedin-page`）

`LinkedinPageProvider`（`linkedin.page.provider.ts:19`）继承个人号 provider，覆盖：

```ts
override identifier = 'linkedin-page';
override name = 'LinkedIn Page';
override isBetweenSteps = true;   // ← 两步式：授权后还要选公司
override refreshWait = true;
```

因为 `isBetweenSteps = true`，README 第 3 节的阶段二回调会调用它的 `companies(accessToken)`（`linkedin.page.provider.ts:138`）拉取用户可管理的组织列表，返回给前端供选择。控制器的两步分发逻辑（`no.auth.integrations.controller.ts:253`）：

```ts
const fetchMethod = 'pages' in integrationProvider ? 'pages'
  : 'companies' in integrationProvider ? 'companies' : null;  // linkedin-page 命中 companies
```

> 个人号 `LinkedinProvider` 另有一个 `company(token, { url })` 方法（`linkedin.provider.ts:197`），那是发帖时按公司主页 URL 解析 `urn:li:organization:<id>` 的工具，与两步式选公司不是一回事，别混淆。

## 6. 令牌格式与 `refreshToken`

| 字段 | 落库内容 |
|------|---------|
| `accessToken` | LinkedIn access_token（标准 Bearer） |
| `refreshToken` | LinkedIn refresh_token（**真实可用**） |
| `expiresIn` | LinkedIn 返回的 `expires_in`（通常约 60 天） |

### `refreshToken`：真实实现（`linkedin.provider.ts:66`）

与 X/Facebook 的空实现不同，LinkedIn 实现了完整刷新：

```ts
async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
  const { access_token: accessToken, refresh_token: refreshToken, expires_in } =
    await (await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token,
        client_id: process.env.LINKEDIN_CLIENT_ID!,
        client_secret: process.env.LINKEDIN_CLIENT_SECRET!,
      }),
    })).json();

  // 刷新后重新拉一次 vanityName / 身份
  const { vanityName } = await (await fetch('https://api.linkedin.com/v2/me', {...})).json();
  const { name, sub: id, picture } = await (await fetch('https://api.linkedin.com/v2/userinfo', {...})).json();
  return { id, accessToken, refreshToken, expiresIn: expires_in, name, picture: picture || '', username: vanityName };
}
```

公司页 provider 覆盖了自己的 `refreshToken`（`linkedin.page.provider.ts:40`），逻辑相同。

### 两个相关标志

- **`oneTimeToken = true`**（`linkedin.provider.ts:25`，仅个人号设置）：标记令牌的一次性特征，落库时作为 `createOrUpdateIntegration` 的 `oneTimeToken` 入参影响存储策略。
- **`refreshWait = true`**（个人号与公司页都设）：刷新时需等待，由 Temporal 刷新工作流读取该标志决定调度行为。

## 7. 错误处理与踩坑

### `handleErrors` 关键映射（`linkedin.provider.ts:44`）

LinkedIn 的映射很简洁，主要是把瞬时错误标为可重试：

| 平台返回包含 | 映射类型 | 含义 |
|------|---------|------|
| `Unable to obtain activity` | `retry` | 瞬时问题，等 5 秒重试 |
| `resource is forbidden` | `retry` | 瞬时权限问题，重试 |

> 没有匹配项时返回 `undefined`，由基类 `fetch` 按状态码兜底（401 → `RefreshToken`，触发用 refresh_token 刷新）。

### 踩坑清单

- **两个 provider、两条回调**：`linkedin` 和 `linkedin-page` 是独立渠道，回调路径不同（`/social/linkedin` vs `/social/linkedin-page`），Portal 里两个 redirect URL 都要配。
- **scope 跨多个产品**：`openid/profile` 来自 OpenID Connect 产品，`*_organization_*` 来自 Advertising/Share 产品。少加一个产品就会导致 `checkScopes` 失败。
- **`prompt=none` 的副作用**：若用户从未授权过，`prompt=none` 可能直接返回错误而非展示同意页。首次连接若异常，可临时去掉 `prompt=none` 排查。
- **公司页选择走 `companies()` 不是 `company()`**：两步式拉列表用前者；后者是发帖时解析单个公司 URL 的工具方法。
- **刷新是真实的**：LinkedIn 是本文唯一实现了 `refreshToken` 的平台，调试令牌过期问题时应检查 Temporal 刷新工作流是否正常触发，而非直接让用户重连。
