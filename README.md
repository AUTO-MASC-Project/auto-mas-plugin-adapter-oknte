# @auto-mas/auto-mas-plugin-adapter-oknte

通过 OK-NTE 运行异环自动化任务。

> **仅支持 Windows。** 在其他系统上，添加和运行托管时都会报错。

## 桌面分身

桌面分身是 Windows 的子会话，同样仅支持 Windows。主桌面和分身是两个 Windows 会话，插件按会话区分进程：任务只结束自己所在桌面的异环启动器和游戏。

## 开发

在本仓运行 `corepack yarn install --immutable`、`corepack yarn typecheck` 和 `corepack yarn build`。将本仓作为 `oknte` 的官方开发工作区登记到 MASuzuran，即可在「插件管理 → 加载插件」中使用。

源码取自 [AUTO-MAS-Cordis-Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/tree/f85836f08bb0fd2a69c502cb8d2a79bb1906f464/plugins/oknte)，本仓独立维护。
