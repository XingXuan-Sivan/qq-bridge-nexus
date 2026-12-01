// 核心动作组：平台无关，一组一个文件。
//
// 加载顺序就是声明顺序；组的排序由各自 `order` 决定，这里只管把文件收齐。
import inboxSnapshot from './inbox_snapshot.mjs';
import say from './say.mjs';
import turnFinish from './turn_finish.mjs';
import getMember from './get_member.mjs';
import memory from './memory.mjs';
import slang from './slang.mjs';
import admin from './admin.mjs';

export default [inboxSnapshot, say, turnFinish, getMember, memory, slang, admin];
