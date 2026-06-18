# X (Twitter) 认证接入

> 源码：`libraries/nestjs-libraries/src/integrations/social/x.provider.ts`
> 认证类型：**OAuth 1.0a**（三脚验证，3-legged）——是本文 4 个平台里唯一不用 OAuth 2.0 的。
> 先读 [`README.md`](./README.md) 了解通用两阶段流程。

X 的特殊性在于：它走 OAuth 1.0a，token 由 `accessToken` + `accessSecret` 两部分组成，且每次发请求都要用这对密钥**手写 HMAC-SHA1 签名**。Postiz 借助 `twitter-api-v2` 这个库完成授权握手，但发帖时为了精细控制又退回到手写签名 + 原生 `fetch`。

## 1. 平台端准备

1. 在 [X Developer Portal](https://developer.x.com/) 创建一个 App（需要具备 OAuth 1.0a 权限、且开启 Read and Write）。
2. 配置回调 URL（Callback URL）为：
   ```
   {X_URL 或 FRONTEND_URL}/integrations/social/x
   ```
   例如 `https://your-postiz.com/integrations/social/x`。
3. 拿到 **API Key** 和 **API Secret**（即 OAuth1 的 consumer key / secret）。

> X 不使用 scope 字段——`scopes = []`（`x.provider.ts:31`）。权限由 App 在 Portal 的 Read/Write 设置决定，而非 OAuth scope。

## 2. 环境变量

| 变量 | 必填 | 说明 |
|------|------|------|
| `X_API_KEY` | 是 | App 的 API Key（OAuth1 consumer key） |
| `X_API_SECRET` | 是 | App 的 API Secret（OAuth1 consumer secret） |
| `X_URL` | 否 | 覆盖回调域名；不填则用 `FRONTEND_URL`。多用于本地/多域名调试 |
| `FRONTEND_URL` | 是 | 回调 URL 的默认基址 |
| `DISABLE_X_ANALYTICS` | 否 | 设置后禁用 X 的分析与自动转发插件 |

回调域名的选择逻辑（`x.provider.ts:259`）：

```ts
(process.env.X_URL || process.env.FRONTEND_URL) + `/integrations/social/x`
```

## 3. `generateAuthUrl` —— 获取 request token

OAuth 1.0a 的第一步是向 X 申请一个临时的 request token，并把用户引导到授权页。

```ts
// x.provider.ts:252
async generateAuthUrl() {
  const client = new TwitterApi({
    appKey: process.env.X_API_KEY!,
    appSecret: process.env.X_API_SECRET!,
  });
  const { url, oauth_token, oauth_token_secret } = await client.generateAuthLink(
    (process.env.X_URL || process.env.FRONTEND_URL) + `/integrations/social/x`,
    { authAccessType: 'write', linkMode: 'authenticate', forceLogin: false }
  );
  return {
    url,                                              // 引导用户跳转的授权页
    codeVerifier: oauth_token + ':' + oauth_token_secret, // 把 request token 对塞进 codeVerifier
    state: oauth_token,                               // 用 oauth_token 作为 state
  };
}
```

关键设计：
- **`codeVerifier` 被复用来存储 `oauth_token:oauth_token_secret`**。OAuth1 没有 PKCE 的 codeVerifier 概念，Postiz 借这个字段把 request token 对带到回调阶段（通过 README 第 3 节描述的 Redis `login:${state}`）。
- `state = oauth_token`，回调时 X 会带回同一个 `oauth_token`，据此从 Redis 取回密钥对。

## 4. `authenticate` —— 用 verifier 换 access token

用户在 X 授权后回调带回 `oauth_token`（=阶段一的 state）和 `oauth_verifier`（=`code`）。

```ts
// x.provider.ts:274
async authenticate(params: { code: string; codeVerifier: string }) {
  const { code, codeVerifier } = params;
  const [oauth_token, oauth_token_secret] = codeVerifier.split(':'); // 取回 request token 对

  const startingClient = new TwitterApi({
    appKey: process.env.X_API_KEY!,
    appSecret: process.env.X_API_SECRET!,
    accessToken: oauth_token,
    accessSecret: oauth_token_secret,
  });

  // code 即 oauth_verifier，换取长期 access token
  const { accessToken, client, accessSecret } = await startingClient.login(code);

  const { data: { username, verified, profile_image_url, name, id } } =
    await client.v2.me({ 'user.fields': ['username','verified','verified_type','profile_image_url','name'] });

  return {
    id: String(id),
    accessToken: accessToken + ':' + accessSecret,  // ⚠️ token 存为 "accessToken:accessSecret"
    name,
    refreshToken: '',
    expiresIn: 999999999,                           // OAuth1 token 不过期
    picture: profile_image_url || '',
    username,
    additionalSettings: [{
      title: 'Verified',
      description: 'Is this a verified user? (Premium)',
      type: 'checkbox' as const,
      value: verified,                              // 连接后让用户确认是否 Premium
    }],
  };
}
```

要点：
- **令牌格式**：`accessToken` 字段实际存的是 `"<token>:<secret>"`。后续所有用到令牌的地方都要 `split(':')` 拆开。这是 X 区别于其他平台的最重要一点。
- **不过期**：`expiresIn: 999999999`，OAuth1 的 access token 长期有效，因此无需刷新。
- **`additionalSettings`**：返回一个 checkbox，连接完成后前端让用户确认账号是否为 Premium。该值影响发帖字数上限（见下）。

## 5. 令牌格式与 `refreshToken`

### 令牌格式

| 字段 | 存储内容 |
|------|---------|
| `accessToken` | `"<oauth access token>:<oauth access secret>"`（冒号分隔） |
| `refreshToken` | 空字符串（OAuth1 无刷新令牌） |
| `expiresIn` | `999999999`（视为永不过期） |

凡需要使用令牌处，统一这样拆：

```ts
const [accessTokenSplit, accessSecretSplit] = accessToken.split(':');
const client = new TwitterApi({
  appKey: process.env.X_API_KEY!, appSecret: process.env.X_API_SECRET!,
  accessToken: accessTokenSplit, accessSecret: accessSecretSplit,
});
```

### `refreshToken`：空实现

```ts
// x.provider.ts:240
async refreshToken(): Promise<AuthTokenDetails> {
  return { id:'', name:'', accessToken:'', refreshToken:'', expiresIn:0, picture:'', username:'' };
}
```

OAuth1 令牌不过期，所以 `refreshToken` 是占位空实现。令牌失效（被用户在 X 端撤销）只能通过**重新连接**解决，对应 `handleErrors` 把 `'Unsupported Authentication'` 映射为 `refresh-token`（提示用户重连）。

### 字数上限取决于 Premium

```ts
// x.provider.ts:39
maxLength(isTwitterPremium: boolean) {
  return isTwitterPremium ? 4000 : 200;
}
```

`isTwitterPremium` 来自 `authenticate` 返回的 `additionalSettings`（Verified 勾选）。

## 6. 发布时的手写 OAuth1 签名（认证延伸）

虽然发布不在本文重点，但 X 的认证有个独特延伸值得记录：**发帖请求不走 `twitter-api-v2`，而是手写 HMAC-SHA1 签名 + 原生 `fetch`**（`x.provider.ts:330` 的 `signOAuth1`）。这是 OAuth 1.0a 认证模型的一部分——每个 API 请求都要用 consumer secret + access secret 现签一次。

```ts
// x.provider.ts:330 —— 签名要点（简化）
private signOAuth1(method, url, accessToken, accessSecret): string {
  const params = {
    oauth_consumer_key: process.env.X_API_KEY!,
    oauth_nonce: randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: accessToken,
    oauth_version: '1.0',
  };
  const baseString = [method.toUpperCase(), pct(url.split('?')[0]), pct(paramString)].join('&');
  const signingKey = `${pct(process.env.X_API_SECRET!)}&${pct(accessSecret)}`;
  params.oauth_signature = createHmac('sha1', signingKey).update(baseString).digest('base64');
  return 'OAuth ' + /* 按 key 排序拼成 Authorization 头 */;
}
```

发帖时把它放进 `Authorization` 头（`x.provider.ts:481`）：

```ts
const tweetResponse = await this.fetch('https://api.x.com/2/tweets', {
  method: 'POST',
  headers: {
    Authorization: this.signOAuth1('POST', tweetUrl, accessTokenSplit, accessSecretSplit),
    'Content-Type': 'application/json',
  },
  body: JSON.stringify(tweetBody),
});
```

## 7. 错误处理与踩坑

### `handleErrors` 关键映射（`x.provider.ts:43`）

| 平台返回包含 | 映射类型 | 用户提示 |
|------|---------|---------|
| `Unsupported Authentication` | `refresh-token` | X 认证已过期，请重新连接账号 |
| `You are not permitted to perform this action` | `bad-body` | 发帖有问题，请检查字数与媒体附件 |
| `maximum of one cashtag` | `bad-body` | 每帖最多一个 $SYMBOL |
| `maximum of 4 items` | `bad-body` | 每帖最多 4 个媒体 |
| `usage-capped` | `bad-body` | 已达上限，请稍后重试 |
| `duplicate-rules` | `bad-body` | 重复内容，请稍后再发 |

### 踩坑清单

- **令牌一定要 `split(':')`**：忘了拆开会导致整个 token 被当成 access token，签名失败。
- **回调域名必须与 Portal 完全一致**：`X_URL`/`FRONTEND_URL` + `/integrations/social/x` 要逐字符匹配 Portal 里配置的 Callback URL，否则 `generateAuthLink` 阶段就报错。
- **App 必须开 Read and Write**：只读权限能完成授权但发帖会返回 `not permitted`。
- **严格的速率限制**：`maxConcurrentJob = 1`（`x.provider.ts:32`），注释指出 X 限制为 3 小时 300 帖。新增并发逻辑时不要调高。
- **本地调试**：X 不接受 `localhost` 回调，需要用 `X_URL` 指向一个可公网访问的隧道域名（如 ngrok）。
