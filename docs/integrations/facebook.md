# Facebook (Page) 认证接入

> 源码：`libraries/nestjs-libraries/src/integrations/social/facebook.provider.ts`
> 认证类型：**OAuth 2.0 + 两步式**（`isBetweenSteps = true`）。
> 先读 [`README.md`](./README.md) 了解通用两阶段流程与两步式机制。

Facebook 是本文里唯一的**两步式**接入：第一步用户授权拿到「用户令牌」，第二步从用户名下的 Page 列表里选一个，落库的实际是该 **Page 的 Page Token**（而非用户令牌）。Postiz 发布的对象始终是 Facebook 主页（Page），不是个人时间线。

## 1. 平台端准备

1. 在 [Meta for Developers](https://developers.facebook.com/) 创建一个 App（类型选 Business）。
2. 添加 **Facebook Login** 产品，配置 Valid OAuth Redirect URI：
   ```
   {FRONTEND_URL}/integrations/social/facebook
   ```
3. 在 App Review 里申请下列权限（生产环境需通过审核，开发模式下可用测试用户）。
4. 拿到 **App ID** 和 **App Secret**。

### 所需 scope（`facebook.provider.ts:19`）

```ts
scopes = [
  'pages_show_list',         // 列出用户管理的 Page
  'business_management',     // 通过 Business Manager 发现 Page
  'pages_manage_posts',      // 发帖
  'pages_manage_engagement', // 管理互动（评论等）
  'pages_read_engagement',   // 读取互动
  'read_insights',           // 读取分析数据
];
```

`authenticate` 会用 `checkScopes` 校验用户**实际授予**的权限是否覆盖以上全部，缺一不可（见第 4 节）。

## 2. 环境变量

| 变量 | 必填 | 说明 |
|------|------|------|
| `FACEBOOK_APP_ID` | 是 | Meta App 的 App ID |
| `FACEBOOK_APP_SECRET` | 是 | Meta App 的 App Secret |
| `FRONTEND_URL` | 是 | 回调 URL 基址 |

> 注意：与 X/LinkedIn/Reddit 不同，Facebook 用的是 `FACEBOOK_APP_ID` / `FACEBOOK_APP_SECRET`（"APP" 而非 "CLIENT"）。

## 3. `generateAuthUrl` —— 标准 OAuth2 授权 URL

```ts
// facebook.provider.ts:185
async generateAuthUrl() {
  const state = makeId(6);
  return {
    url:
      'https://www.facebook.com/v20.0/dialog/oauth' +
      `?client_id=${process.env.FACEBOOK_APP_ID}` +
      `&redirect_uri=${encodeURIComponent(`${process.env.FRONTEND_URL}/integrations/social/facebook`)}` +
      `&state=${state}` +
      `&scope=${this.scopes.join(',')}`,   // 注意：FB 的 scope 用逗号分隔
    codeVerifier: makeId(10),              // 占位随机串，FB 不使用 PKCE
    state,
  };
}
```

要点：
- 用 Graph API `v20.0` 的 OAuth dialog。
- scope 用**逗号**连接（OAuth2 标准是空格，但 FB 接受逗号）。
- `codeVerifier` 仅为占位，Facebook 不走 PKCE。

## 4. `authenticate` —— 换长效用户令牌 + 校验权限

Facebook 的 `authenticate` 做了四件事：短令牌 → 长令牌 → 校验权限 → 拉用户信息。

```ts
// facebook.provider.ts:219
async authenticate(params: { code: string; codeVerifier: string; refresh?: string }) {
  // ① code 换短期 access_token
  const getAccessToken = await (await fetch(
    'https://graph.facebook.com/v20.0/oauth/access_token' +
    `?client_id=${process.env.FACEBOOK_APP_ID}` +
    `&redirect_uri=${encodeURIComponent(`${process.env.FRONTEND_URL}/integrations/social/facebook${params.refresh ? `?refresh=${params.refresh}` : ''}`)}` +
    `&client_secret=${process.env.FACEBOOK_APP_SECRET}` +
    `&code=${params.code}`
  )).json();

  // ② 短令牌换长效令牌（fb_exchange_token）
  const { access_token } = await (await fetch(
    'https://graph.facebook.com/v20.0/oauth/access_token' +
    '?grant_type=fb_exchange_token' +
    `&client_id=${process.env.FACEBOOK_APP_ID}` +
    `&client_secret=${process.env.FACEBOOK_APP_SECRET}` +
    `&fb_exchange_token=${getAccessToken.access_token}&fields=access_token,expires_in`
  )).json();

  // ③ 拉取已授予权限，强校验 scope
  const { data } = await (await fetch(
    `https://graph.facebook.com/v20.0/me/permissions?access_token=${access_token}`
  )).json();
  const permissions = data.filter((d:any) => d.status === 'granted').map((p:any) => p.permission);
  this.checkScopes(this.scopes, permissions);  // 缺权限 → 抛 NotEnoughScopes

  // ④ 拉用户基本信息
  const { id, name, picture } = await (await fetch(
    `https://graph.facebook.com/v20.0/me?fields=id,name,picture&access_token=${access_token}`
  )).json();

  return {
    id, name,
    accessToken: access_token,
    refreshToken: access_token,                        // 长效令牌同时存为 refreshToken
    expiresIn: dayjs().add(59, 'days').unix() - dayjs().unix(), // ~59 天
    picture: picture?.data?.url || '',
    username: '',
  };
}
```

要点：
- **两段令牌兑换**：先 `code` 换短期令牌，再用 `fb_exchange_token` 换长效（~60 天）用户令牌。
- **权限强校验**：调 `/me/permissions` 取出 `status==='granted'` 的权限，与 `this.scopes` 比对，缺任意一个就抛 `NotEnoughScopes`，前端会提示用户重新授权并勾全权限。
- 此时返回的还是**用户令牌**（user token）。真正发帖要用的 Page Token 在第二步获取。

## 5. 两步式：选择 Page 并落库 Page Token

因为 `isBetweenSteps = true`，README 第 3 节描述的阶段二回调在落库用户令牌后，会再调一次 `pages(accessToken)` 把可发布的 Page 列表返回给前端。

### `pages()` —— 枚举所有可管理的 Page（`facebook.provider.ts:276`）

```ts
async pages(accessToken: string) {
  const seenIds = new Set<string>();
  const allPages: any[] = [];
  const fetchPaginated = async (startUrl) => { /* 翻页累加，去重 */ };

  // 来源一：用户在 OAuth 对话框里明确勾选共享的 Page
  await fetchPaginated(
    `https://graph.facebook.com/v20.0/me/accounts?fields=id,username,name,access_token,picture.type(large)&limit=100&access_token=${accessToken}`
  );

  // 来源二：通过 Business Manager 发现「未在 OAuth 步骤勾选」的 Page
  let bizUrl = `https://graph.facebook.com/v20.0/me/businesses?access_token=${accessToken}`;
  while (bizUrl) {
    const bizResponse = await (await fetch(bizUrl)).json();
    for (const business of bizResponse.data ?? []) {
      await fetchPaginated(`.../${business.id}/owned_pages?...`);   // 自有 Page
      await fetchPaginated(`.../${business.id}/client_pages?...`);  // 代管 Page
    }
    bizUrl = bizResponse.paging?.next;
  }
  return allPages; // 每个元素含该 Page 的 access_token（Page Token）
}
```

注意 `me/accounts` 返回的每个 Page 都自带一个 `access_token`——这就是 **Page Token**。

### 第二步端点：`POST /integrations/public/provider/:id/connect`

用户从 `pages` 列表选定一个 Page 后，前端调此端点（`no.auth.integrations.controller.ts:309`）：

```ts
@Post('/public/provider/:id/connect')
async saveProviderPage(@Param('id') id: string, @Body() body: any) {
  const organization = await ioRedis.get(`organization:${body.state}`); // 仍靠 state 还原组织
  const org = await this._organizationService.getOrgById(organization);
  return this._integrationService.saveProviderPage(org.id, id, body); // 落库选中 Page 的 Page Token
}
```

最终 `integration.service.ts:284` 的 `saveProviderPage` 把所选 Page 的 **Page Token** 写入渠道。**发帖用的是 Page Token，不是用户令牌。**

### 重连：`reConnect`（`facebook.provider.ts:201`）

重连已有渠道时不走选择列表，而是用 `fetchPageInformation(accessToken, { page: requiredId })`（`facebook.provider.ts:338`）按既定 Page ID 直接定位并取回新的 Page Token。`fetchPageInformation` 的查找顺序与 `pages()` 一致：先 `/me/accounts`，再 Business Manager 的 `owned_pages` / `client_pages`。

## 6. 令牌格式与 `refreshToken`

| 字段 | 落库内容 |
|------|---------|
| `accessToken` | **选中 Page 的 Page Token**（第二步写入） |
| `refreshToken` | 用户长效令牌（`authenticate` 里设为同 `access_token`） |
| `expiresIn` | ~59 天 |

### `refreshToken`：空实现（`facebook.provider.ts:173`）

```ts
async refreshToken(refresh_token: string): Promise<AuthTokenDetails> {
  return { refreshToken:'', expiresIn:0, accessToken:'', id:'', name:'', picture:'', username:'' };
}
```

Facebook 不通过 refresh_token 续期。Page Token 通常长期有效（由长效用户令牌派生）；令牌失效时靠 `handleErrors` 把 `Error validating access token` / `490` / `REVOKED_ACCESS_TOKEN` 映射为 `refresh-token`，提示用户**重新认证**而非自动刷新。

## 7. 错误处理与踩坑

### `handleErrors` 关键映射（`facebook.provider.ts:34`）

Facebook 的错误码映射是 4 个平台里最详尽的，按 Graph API error subcode 判断：

| 平台返回包含 | 映射类型 | 含义 |
|------|---------|------|
| `Error validating access token` / `490` / `REVOKED_ACCESS_TOKEN` | `refresh-token` | 令牌失效/被撤销，需重新认证 |
| `1404078` | `refresh-token` | 缺少 Page 发布授权，需重连 |
| `1366046` | `bad-body` | 图片需小于 4MB 且为 JPG/PNG |
| `1390008` | `bad-body` | 发帖过快，请放慢 |
| `1346003` / `1404102` | `bad-body` | 内容被判定违规 / 违反社区规范 |
| `1404006` | `bad-body` | 需通过 FB 安全检查 |
| `1609008` | `bad-body` | 不能发 Facebook.com 链接 |
| `1349125` / `2061006` | `bad-body` | 内容格式/URL 格式无效 |
| `1404112` | `bad-body` | 账号被临时限制访问数日 |
| `1363047` / `1609010` | `bad-body` | FB 服务暂时不可用 |
| `status === 401`（兜底） | `bad-body` | 未知错误，请稍后重试或联系支持 |

### 踩坑清单

- **落库的是 Page Token 不是 User Token**：调试时若发帖 401，先确认渠道里存的是第二步选定 Page 的令牌。
- **scope 必须全勾**：`checkScopes` 是硬校验，用户在授权页若取消勾选任一权限，`authenticate` 直接抛 `NotEnoughScopes`。生产环境这些权限需通过 Meta App Review。
- **两种 Page 来源**：仅靠 OAuth 对话框勾选可能漏掉 Business Manager 名下的 Page，`pages()` 因此额外查 `owned_pages`/`client_pages`。新增逻辑时不要删掉 Business Manager 分支。
- **回调 URL 在 refresh 模式下会带 `?refresh=`**：`authenticate` 拼 `redirect_uri` 时会附加 `?refresh=${params.refresh}`，必须与 Meta 后台配置的 Redirect URI 规则兼容（Meta 按前缀匹配，通常无碍）。
- **App 处于开发模式时**：只有 App 角色内的测试用户能完成授权，外部账号会在授权页报错。
