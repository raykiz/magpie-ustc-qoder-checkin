# Windows 实机验收

这份分支是 Windows 适配的候选版本，版本号 `0.3.0-rc.1`。**在 Windows 实机验收完成前，不应把它作为 Windows 稳定版发布到 npm。**

## 安装测试版

从 `windows-support` 分支安装：

```powershell
magpie plugin add github:raykiz/magpie-ustc-qoder-checkin#windows-support
magpie plugin use magpie-ustc-qoder-checkin qoder-cn
```

在 Magpie 的 Settings → Usage → Plugins → Daily check-in 中启用 Qoder CN，并确认已登录 Qoder CN 账号。

## 测试 A：CDP 专用的 Chrome

1. 打开 Qoder CN 的用量卡片。
2. 点 **打开 USTC 任务页**。Windows 上插件会在 Magpie 的配置目录下创建 `ustc-qoder-chrome-profile`，并用它启动一个专用 Chrome 窗口，同时打开 `https://tokenworks.ustc.edu.cn/qoder/`。
3. 在这个专用窗口登录 USTC。窗口要保持打开（可以最小化）。
4. 回到 Magpie 刷新用量。应看到：
   - `USTC 待发放积分`：与网页上的「待发放」总额一致；
   - `USTC 未完成任务`：当前应只有未完成/进行中的任务名称；
   - `USTC 自动续领`：与网页上的开关状态一致；
   - 操作：`打开 USTC 任务页`、`关闭自动续领` 或 `开启自动续领`。
5. 点一次自动续领的开关，确认网页和卡片状态都变化，再恢复为原先的开启状态。
6. 执行 `magpie quota qoder-cn` 和 `magpie accounts checkin --json`，看结果是否正常。

如果端口 9223 被占用，先设置环境变量 `USTC_QODER_CDP_PORT`（例如 `9223` 以外的端口），重启 Magpie 后再点 **打开 USTC 任务页**。

## 测试 B：手动 Cookie 文件

在插件提示的 Magpie 配置目录（Windows 通常是 `%APPDATA%\magpie`）下创建 `ustc-qoder-cookie.txt`：

```text
qseat_sid=...; qseat_csrf=...
```

也可以启动 Magpie 前设置 `USTC_QODER_COOKIE` 环境变量。手动来源优先于 CDP；测试时记得区分是谁提供的 Cookie。

## 需要记录的结果

- Windows 版本和 Chrome 版本；
- `magpie plugin` / `magpie quota qoder-cn` 的输出；
- 专用 Chrome 能否打开、CDP 端口有没有响应；
- 卡片上的待发放积分和未完成任务是否与网页一致；
- 自动续领切换和恢复是否成功；
- `magpie accounts checkin --json` 的结果。

## 已知限制

- 当前只验证过 macOS Chrome 上的 CDP 读 Cookie；Windows 的 Chrome 路径、启动参数和真实 CDP 连接尚未实机验证。
- CDP 方式要求专用 Chrome 窗口运行中；把窗口关掉后就不能读取它的 Cookie，需要再次打开。
- 没有实现 Windows 的 App-Bound Cookie 解密，也不应该依赖旧的 DPAPI 方案。
- 手动 Cookie 过期后需要重新写入。
