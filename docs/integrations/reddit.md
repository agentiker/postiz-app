# Reddit 认证接入

> 源码：`libraries/nestjs-libraries/src/integrations/social/reddit.provider.ts`
> 认证类型：**OAuth 2.0**（`duration=permanent` 获取持久 refresh_token，Basic Auth 兑换）。
> 先读 [`README.md`](./README.md) 了解通用两阶段流程。

Reddit 走标准 OAuth 2.0，但有两个鲜明特征：①授权 URL 带 `duration=permanent` 以拿到**长期 refresh_token**；②令牌兑换用 **HTTP Basic Auth**（`client_id:client_secret` 的 base64）而非把凭据放 body。它**非两步式**，但发帖按 subreddit 进行。

## 1. 平台端准备

1. 登录 Reddit，到 [apps preferences](https://www.reddit.com/prefs/apps) 创建一个 App，类型选 **web app**。
2. 配置 redirect URI：
   ```
   {FRONTEND_URL}/integrations/social/reddit
   ```
3. 创建后页面上：App 名称下方的字符串是 **client_id**，`secret` 字段是 **client_secret**。
4. Reddit 要求所有 API 请求带规范的 **User-Agent**，在 App 设置里也建议填写。

### 所需 scope（`reddit.provider.ts:26`）

```ts
scopes = ['read', 'identity', 'submit', 'flair'];
// read     —— 读取内容
// identity —— 获取账号身份（/api/v1/me）
// submit   —— 发帖
// flair    —— 设置 flair（板块要求时）
```

`authenticate` 用 `checkScopes` 强校验返回的 `scope` 覆盖以上全部。

## 2. 环境变量

| 变量 | 必填 | 说明 |
|------|------|------|
| `REDDIT_CLIENT_ID` | 是 | App 的 client_id |
| `REDDIT_CLIENT_SECRET` | 是 | App 的 secret |
| `FRONTEND_URL` | 是 | 回调 URL 基址 |

## 3. `generateAuthUrl` —— 带 `duration=permanent`

```ts
// reddit.provider.ts:70
async generateAuthUrl() {
  const state = makeId(6);
  const codeVerifier = makeId(30);
  const url = `https://www.reddit.com/api/v1/authorize?client_id=${
    process.env.REDDIT_CLIENT_ID
  }&response_type=code&state=${state}&redirect_uri=${encodeURIComponent(
    `${process.env.FRONTEND_URL}/integrations/social/reddit`
  )}&duration=permanent&scope=${encodeURIComponent(this.scopes.join(' '))}`;
  return { url, codeVerifier, state };
}
```

要点：
- **`duration=permanent`** 是关键。不加它 Reddit 只发临时 token（1 小时、无 refresh_token）；加上才返回可长期使用的 `refresh_token`。
- scope 用空格分隔。
- `codeVerifier` 为占位随机串。

## 4. `authenticate` —— Basic Auth 兑换 + 校验 + 拉身份

```ts
// reddit.provider.ts:85
async authenticate(params: { code: string; codeVerifier: string }) {
  // ① code 换 token —— 用 Basic Auth 携带 client 凭据
  const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn, scope } =
    await (await this.fetch('https://www.reddit.com/api/v1/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(
          `${process.env.REDDIT_CLIENT_ID}:${process.env.REDDIT_CLIENT_SECRET}`
        ).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: `${process.env.FRONTEND_URL}/integrations/social/reddit`,
      }),
    })).json();

  this.checkScopes(this.scopes, scope);  // 强校验授权范围

  // ② 拉账号身份 —— 注意是 oauth.reddit.com 域名 + Bearer
  const { name, id, icon_img } = await (await this.fetch(
    'https://oauth.reddit.com/api/v1/me',
    { headers: { Authorization: `Bearer ${accessToken}` } }
  )).json();

  return {
    id, name,
    accessToken, refreshToken, expiresIn,
    picture: icon_img?.split?.('?')?.[0] || '', // 去掉头像 URL 的 query 串
    username: name,
  };
}
```

要点：
- **Basic Auth 兑换令牌**：`Authorization: Basic base64(client_id:client_secret)`，client 凭据放在请求头而非 body——这是 Reddit 与 LinkedIn（凭据放 body）的差异。
- **两套域名**：换 token 用 `www.reddit.com`，调用 API（如 `/api/v1/me`）用 `oauth.reddit.com` + `Bearer`。
- **scope 强校验**：`checkScopes(this.scopes, scope)` 缺权限即抛 `NotEnoughScopes`。
- 头像 URL 截断 `?` 之后的查询参数。
- 走的是基类 `this.fetch`，自带 429/限流重试。

## 5. 令牌格式与 `refreshToken`

| 字段 | 落库内容 |
|------|---------|
| `accessToken` | Reddit access_token（Bearer，约 1 小时有效） |
| `refreshToken` | Reddit refresh_token（因 `duration=permanent` 而长期有效） |
| `expiresIn` | access_token 的 `expires_in`（通常 3600 秒） |

### `refreshToken`：真实实现（`reddit.provider.ts:34`）

access_token 很快过期，所以 Reddit 实现了完整刷新，同样用 Basic Auth：

```ts
async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
  const { access_token: accessToken, expires_in: expiresIn } =
    await (await this.fetch('https://www.reddit.com/api/v1/access_token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(
          `${process.env.REDDIT_CLIENT_ID}:${process.env.REDDIT_CLIENT_SECRET}`
        ).toString('base64')}`,
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    })).json();

  // 刷新后重新拉一次身份
  const { name, id, icon_img } = await (await this.fetch(
    'https://oauth.reddit.com/api/v1/me',
    { headers: { Authorization: `Bearer ${accessToken}` } }
  )).json();

  return { id, name, accessToken, refreshToken, expiresIn,
           picture: icon_img?.split?.('?')?.[0] || '', username: name };
}
```

注意：刷新只换新的 `access_token`，`refresh_token` 原样保留（Reddit 的 permanent refresh_token 不轮换）。由 Temporal 刷新工作流在 access_token 临近过期时调用。

## 6. 错误处理与踩坑

### `handleErrors`

Reddit provider **未 override `handleErrors`**，沿用基类默认（`social.abstract.ts:53` 返回 `undefined`）。因此错误归一完全交给基类 `fetch` 的状态码逻辑：429/限流自动等 5 秒重试，401 抛 `RefreshToken` 触发刷新。

### 踩坑清单

- **没有 `duration=permanent` 就没有 refresh_token**：这是最常见的坑。漏掉它，渠道连上后约 1 小时就失效且无法自动刷新，表现为「连上没多久就掉线」。
- **换 token 与调 API 域名不同**：`www.reddit.com/api/v1/access_token`（换/刷新）vs `oauth.reddit.com/...`（业务 API）。用错域名会 401/404。
- **严格速率限制**：`maxConcurrentJob = 1`（`reddit.provider.ts:22`），注释指出 Reddit 限制约每秒 1 请求。不要为提速调高并发。
- **User-Agent 要求**：Reddit 对缺失/雷同的 User-Agent 会限流甚至封禁。生产部署需确保出站请求带规范 UA。
- **发帖以 subreddit 为单位**：`post` 会遍历 `settings.subreddit` 逐个板块提交（`reddit.provider.ts:186`），媒体上传走 `/api/media/asset` + S3 直传 + WebSocket 回执（`reddit.provider.ts:129`、文件顶部 `global.WebSocket = WebSocket`）。这些属发布范畴，认证阶段无需关心，但调试发帖失败时需留意板块的 flair/权限要求（对应申请了 `flair`/`submit` scope）。
- **scope 全勾**：与 LinkedIn/Facebook 一样是硬校验，授权页若被用户裁剪权限会直接 `NotEnoughScopes`。
