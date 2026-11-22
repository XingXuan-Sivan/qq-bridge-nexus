// 会话文法夹具：key.mjs 不再猜平台，纯模块测试得自己登记一次。
import { configureKeys } from '../../src/session/key.mjs';

configureKeys({ platform: 'qq', types: { group: 'group', private: 'direct' } });
