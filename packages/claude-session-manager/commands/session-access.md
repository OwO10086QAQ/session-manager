---
description: 查看或设置当前 Claude Code 会话的跨会话档位
argument-hint: "[none|contact|manage]"
allowed-tools: Bash(node:*)
---
!`node "$CLAUDE_PLUGIN_ROOT/helper/session-access.js" $ARGUMENTS`

只根据上面的命令输出简短确认；不要调用其它工具，也不要自行更改授权。
