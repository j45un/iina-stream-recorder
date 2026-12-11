## 改了什么

<!-- 一句话说清动机，别只贴 diff -->

## 怎么验证的

- [ ] `make test` 通过（语法检查 + 逻辑自测）
- [ ] `make pack` 通过（含包结构校验）
- [ ] 在真机上试过：<!-- 描述你点了什么、看到了什么 -->

## 需要注意的地方

<!-- 动过菜单 / 悬浮层 / 转封装的话，说明为什么不会重现已知的那几个崩溃：

     - 菜单项创建后不再改写 .title/.selected/.enabled（多开时 NSMenuItem 会被释放，
       unowned 引用一写就 abort）
     - 插件入口里不调 menu.forceUpdate()（启动阶段在 dispatch_once 里，重入直接 SIGTRAP）
     - overlay 只在 iina.plugin-overlay-loaded 之后才调 setClickable（之前会与主队列
       争抢 lazy overlayView 的初始化）
-->
