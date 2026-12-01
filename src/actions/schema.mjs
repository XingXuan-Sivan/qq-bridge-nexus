// 参数只有一种写法：zod。
//
// 核心组与平台组共用这里的 `z`，所以「参数长什么样」在任何一层都是同一套 schema，
// 不存在把别的类型 DSL 翻译成 zod 的中间层。会话身份两件套（key/token）也在这里，
// 因为它们是每个 op 都要带的公共字段，不该由每个动作自己再写一遍。
import { z } from 'zod';
import { TOKEN_FIELD_HINT } from '../runtime/prompt-texts/notices/identity.mjs';

export { z };

export const KEY_HINT = '会话 key，格式 <平台>[@<账号>]:<类型>:<id>，例如 <平台>:group:123456789';

export const SESSION_FIELDS = {
  key: z.string().describe(KEY_HINT),
  token: z.string().describe(TOKEN_FIELD_HINT)
};
