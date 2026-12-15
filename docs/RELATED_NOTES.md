# 智能关联（Part B）
「相关推荐」默认开启，仅显示入口；关闭后保留本浏览器的选择。用户明确确认后，按需向硅基流动发送所选笔记和最近至多 39 条笔记的文字片段。不读取或传送音频。返回最多三个待确认推荐，展开查看原文；只有点击「确认关联」才添加双向关系。区分「忽略推荐」与「解除关联」，两者都不会在下次搜索复活。关闭推荐不影响已确认关联。未配置时不影响录音、整理或待办。
使用 PostgreSQL real[] 持久化分片向量及近邻打分，MVP 的数据量不需要另部署向量服务；没有 ANN 索引。输入是已保存的笔记正文，语音转写或摘要须先保存为笔记。不开启默认批量处理，不强制分组。
接入：在 app.py 导入 make_router，在已有 connect 定义之后、静态资源 mount 之前执行 app.include_router(make_router(connect))；ui.jsx 导入 Related，在每个便签条目下渲染 <Related note={item} enabled={relatedEnabled} entries={data.entries} />；全局开关仅管理能否发起推荐。
配置：仅服务端 .env.local：KNOWLEDGE_EMBEDDING_API_KEY=（为空时关闭请求），KNOWLEDGE_EMBEDDING_BASE_URL=https://api.siliconflow.cn/v1，KNOWLEDGE_EMBEDDING_MODEL_ID=Pro/BAAI/bge-m3。默认不自动发送笔记。供应商会收到文字，可能计费，密钥不上 Git。
回滚：移除路由和界面即可停用；需要清除索引和取消关联记录时，仅移除 echo_related_vectors、echo_related_dismissals 与 echo_related_confirmed 表。
