# 成果分类与多任务进度

## 普通成果只按三类目录保存

默认在对话交付；用户要求保存成果或已有适用约定时，按用途使用当前学生工作空间的 `创作成果/01_选题/`、`创作成果/02_文案与策划/`、`创作成果/03_分析报告/`，分别放选题与内容候选、完整文案与策划、分析与诊断。只创建本次需要的目录，同一成果只保存一处，默认一份文件承接多个候选与配套说明。默认 `YYYY-MM-DD_主题.md`，用学生所在地的保存日期；同名递增 `_02`，用户明确指定修改现有文件时先读当前内容再按范围修改。保存后回读并提供真实入口。

保存一份成稿不创建 `.an`、任务记录、输入绑定、快照、作品索引或日常历史目录，不为每条作品另建项目根目录。用户指定路径或格式优先；正式定位、风格档案及其历史继续用各自专门入口。

## 进度保存须有明确范围

只有用户明确要求保存进度、跨会话恢复，或已有适用的连续进度保存授权时，才初始化或更新状态。普通“保存这篇”“采用这个方案”、当前对话的“继续”和档案维护不自动授权任务状态；仅查看已有进度使用只读命令。以下写入参数 `--save-progress` 表示调用方已核对这一授权，不替代真实用户指令。

新任务由助手生成不重名的稳定ID，默认 `YYYYMMDD-HHMMSS-随机短码`，只用英文字母、数字、短横线、下划线，最长80字符；不要求学生命名。使用当前学生工作空间根目录作为 `--project`，同一作品跨技能沿用同一ID，各技能状态分开；不同作品使用不同ID。状态默认在 `.an/tasks/<任务ID>/<状态目录键>/state.json`，历史在相邻 `history/`，不复制定位或风格。

```text
python3 SKILL_DIR/scripts/project_state.py init --project PROJECT_ROOT --skill SKILL_KEY --task TASK_ID --save-progress
python3 SKILL_DIR/scripts/project_state.py show --project PROJECT_ROOT --skill SKILL_KEY --task TASK_ID
python3 SKILL_DIR/scripts/project_state.py list --project PROJECT_ROOT --skill SKILL_KEY
python3 SKILL_DIR/scripts/project_state.py apply --project PROJECT_ROOT --skill SKILL_KEY --task TASK_ID --save-progress --expect-version 1 --input PATCH_JSON
```

用本包实际绝对路径、工作空间根目录、任务ID和更新JSON替换占位符。技能键为 `personal-ip`、`marketing`、`video-analysis`、`benchmark-rewrite`、`content-fission` 中的实际任务；脚本使用Python 3.10+标准库，无Python时可用可靠文件工具按同样的隔离、历史和回读规则完成，不把缺脚本能力当创作门槛。没有进度授权不运行写入命令，也不额外把补丁JSON留为普通成果。

状态只记录真实输入路径与内容指纹、已采用选择、成果路径、依赖、待解决事项和恢复点，不复制正文。路线与采用方案的依赖使用 `choice:<键>`，事实用 `fact:<键>`，上游成果用 `artifact:<键>`；改变选择与改变事实同样使实际依赖成果待复核。用户明确要求原位修改已存成果时，先读当前文件再按范围修改；重新登记该 artifact 时设置 `allow_in_place: true`，不为记录进度强制另存同一作品。没有原位修改授权不得使用该标记。旧状态历史保留旧内容指纹与修订关系，不宣称能据此恢复已覆盖的作品正文。更新JSON沿用脚本的 `facts`、`artifacts`、`stages`、`choices`、`resume_point` 等字段；新任务隔离不改变各技能的专业站点与完成条件。先真实保存成果，再登记成果与依赖；完整稿未交付、候选未选定不能记成全流程完成。版本冲突时重读，不用旧快照覆盖新状态。获准保存进度时的内部状态历史不等于为普通成果创建额外版本目录。

### 任务状态的目录键与命令键

安装标识 `an-*` 用于发现技能；状态目录键用于定位进度，两者按下表对应，不凭安装目录名猜测保存路径。继续已有记录时沿用其真实入口，不自动改名、迁移或复制状态。

| 安装标识 | 状态目录键 | `project_state.py --skill` |
| --- | --- | --- |
| `an-personal-ip` | `personal-ip` | `personal-ip` |
| `an-marketing` | `marketing` | `marketing` |
| `an-video-analysis` | `video-analysis` | `video-analysis` |
| `an-benchmark-rewrite` | `benchmark-rewrite` | `benchmark-rewrite` |
| `an-content-fission` | `content-fission` | `content-fission` |
| 其余技能 | 与实际安装标识相同，如 `an-deep-positioning`、`an-product-selling-points` | 不传给通用脚本；按该技能专门协议或可靠文件工具处理 |

例如IP任务使用 `.an/tasks/<任务ID>/personal-ip/state.json`，深度定位任务使用 `.an/tasks/<任务ID>/an-deep-positioning/state.json`。本表不增加各技能的保存权限，也不要求没有进度授权的任务创建目录。历史入口以实际记录为准；检测到同一任务有多个相互冲突的入口时保留原文件并澄清，不静默合并。

## 恢复与旧记录

续做沿用已明确的任务ID或用户指定成果、题目；用户明确要求恢复同一学生、当前授权工作空间内的任务时，可在新的聊天或会话继续，不以原聊天编号作为拒绝条件。只读列出当前工作空间相关任务即可，不跨工作空间搜索。可以唯一判断时直接承接；多个任务无法判断才问选哪一个，不按最后修改时间擅自采用，不为读取先初始化。`show/list` 不创建目录或新版本。

已有 `.an/<技能>/` 或 `.huahuo/<技能>/` 是旧单任务入口，明确恢复它时用 `show --legacy`，获准续写时用 `apply --legacy --save-progress`。旧入口不用于新任务初始化；新任务必须传 `--task`，不能同时传 `--legacy`，不自动迁移、合并、删除或把旧事实继承给新任务。任务ID不同的状态即使技能相同也互不覆盖；共用档案改变时只复核依赖变化的部分。

没有写入能力、授权或可确定任务时保留当前成果，说明尚未保存或恢复哪部分，不假称已持久记住。明确指定其他保存方式时遵从其范围并保持任务隔离。跨设备需实际取得同一获准任务文件及所需成果；本地进度不会因同一聊天自动同步。普通暂停不写文件，只在当前对话保留继续位置。
