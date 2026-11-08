# 项目约定

- 在本目录开发 CaptionLens。使用 pnpm、严格 TypeScript、React、Vite、Chrome Manifest V3。
- 项目包名为 captionlens，产品名称为 CaptionLens。
- pnpm build 必须通过；变更字幕解析、播放器控制或平台适配时运行对应测试。
- 使用宿主提供的应用管理工具运行预览服务。不要修改用户浏览器配置文件来安装扩展。
- 运行产物在 dist，发行包在 release。只将产品运行所需的文件打入安装包。
- Bilibili、YouTube 按用户要求自动展开字幕栏，仅申请这两个站点的访问权限；其他网站仍使用点击扩展图标的 activeTab 授权，不申请全站权限。
