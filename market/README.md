# 插件市场索引源

这里放**默认索引源**：一份手写清单（`sources.json`）和它生成出来的索引（`index.json`）。

索引格式是开放规范——任何人对着一份按 [契约 §2](../docs/spec/PLUGIN_MARKET.md) 写的 JSON 放在一个 HTTPS 地址上，
就是一个可用的源，不需要注册、不需要审核、不需要经过本仓库。本目录只是「默认源」这一个实例。

## 目录内容

| 文件 | 手写还是生成 | 作用 |
| --- | --- | --- |
| `sources.json` | **手写** | 清单：每个插件一行，说明它的仓库地址、可选 ref / 子目录，以及上游清单里没有的展示字段 |
| `index.json` | **生成**，不要手改 | 控制台真正读取的索引。CI 用 `git diff --exit-code market/index.json` 校验它是否与清单同步 |

## 清单格式

默认源暂时没有外部插件。Soulkit 记忆和黑话词库随 Nexus 分发，在「已安装」中管理。下面是格式示例，提交时请换成实际插件和仓库。

```json
{
  "format": 1,
  "plugins": [
    {
      "name": "reading-list",
      "repo": "example/reading-list",
      "title": "共读书单",
      "description": "记录每个读书群的书单和阅读进度。",
      "category": "工具",
      "tags": ["阅读", "群聊"]
    }
  ]
}
```

- `name`：必填，必须等于插件 `plugin.json` 里的 `id`。生成时会拿仓库里的清单核对，不一致直接失败。
- `repo`：必填，`owner/repo`；仓库必须是公开的。
- `ref`：可选，分支 / 标签 / 提交。省略时用仓库默认分支。
- `directory`：可选，插件在仓库里的子目录。省略时仓库根就是插件根。
- `title` / `description` / `category` / `tags`：可选，覆盖上游清单里的同名字段。**`category` 是自由文本**，写什么由你定（写「人格」「tools」「乱七八糟」都行），系统不会校验取值，也不会假定有哪些分类。
- `platforms` / `coreVersion`：不在这里写，直接从插件清单读；清单声明的是适用范围，不写表示所有平台、所有桥接版本。
- `zip`：可选，直接指定下载地址。给了它就不再从 Release 里找。

## 生成

```bash
npm run market:index
```

脚本逐条读仓库里的 `plugin.json`（校验 id 与版本）→ 取最新 Release 里的第一个 `*.zip` → 取 `download_count` / `published_at` → 按 `name` 排序写 `index.json`。

`--dry-run` 只打印结果，不写盘：

```bash
node scripts/market-index.mjs --dry-run
```

## 自己搭一个源

1. 照契约 §2 写一份 `index.json`（或直接改本目录的 `sources.json` 后用上面的命令生成）。
2. 把文件放到任何能被 HTTPS 访问的地方（GitHub raw、对象存储、自己的静态站）。
3. 在 `config.json` 里加一条：

```json
{
  "plugins": {
    "market": {
      "indexes": [
        { "url": "https://example.com/plugins/index.json", "title": "我的插件源" }
      ]
    }
  }
}
```

4. 刷新控制台的插件市场页。

地址只接受 `https:`；本机调试可以写 `http://127.0.0.1:端口/...`。多个源按配置顺序出现在下拉里，第一个是默认源。
