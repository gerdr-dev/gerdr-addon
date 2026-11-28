# 实时语音

通过 SubHub 和 AI 实时通话。中央蓝色波形显示你的麦克风音量，绿色波形显示 AI 的音量，每边 4 条线。AI 说话时也可以直接插话。

![双方同时说话时的通话界面](screenshot.png)

1. 在 **设置 → 扩展 → 实时语音**中填写 SubHub 地址和 API Key。SubHub 需要提供 `POST /v1/live/sessions`，并将下游 Key 的模型路由到有 GPT-Live 权限的 OpenAI 项目。默认模型为 `gpt-live-1.1`，也可以填写 SubHub 的模型别名。
2. 从侧栏或命令面板打开**实时语音**，点**开始通话**并授权麦克风。手机上的入口在侧栏底部。
3. 通话时可以静音或挂断。关闭通话窗口也会结束通话。

SubHub 负责建连，通话音频通过 WebRTC 在设备和 OpenAI 之间传输。
