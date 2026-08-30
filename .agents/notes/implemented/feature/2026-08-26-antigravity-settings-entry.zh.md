# Agent Note: Antigravity contributes its Web dashboard entry to Settings

Status: implemented

[English](2026-08-26-antigravity-settings-entry.md) | 中文

## Problem

Antigravity 控制面是由集成包拥有的同源完整页面，而 Web 应用的可发现管理导航位于设置面板中。要求用户手动编辑浏览器 URL 会隐藏已安装能力。把 AGY 写进设置外壳则会让未加载集成包的环境出现失效入口，并让核心 UI Chrome 负责具体功能的路由。

## Decision

`@deepseek-ai/dsh-antigravity-orchestrator` 提供动态 Web Client Bundle，并注册一个名为 `agy` 的 `settings.section` 项。激活该项后使用 `location.assign` 导航当前页面到同源控制面，因此浏览器后退会返回 Web GUI。为避免跳转开始时露出底层页面，section 在导航开始时保持挂载；同时保留原生链接作为备用入口。

Host 会规范化配置的 `routePrefix`，并通过 `webserver/index-inject` 发布给浏览器。浏览器只会把该路径解析到当前 origin，不接受外部控制面 origin。没有 Host 投影时，客户端回退到产品默认的 `/agy`。

该贡献属于集成包自身 Fiber。停用或移除集成包时，Settings 项、locale 字典、控制面路由和注入的路由值一并移除。Settings 外壳不感知 AGY，只对功能自有的 section id 使用现有默认图标。

## Alternatives considered

**把 AGY 硬编码进 Settings 外壳。** 拒绝，因为外壳会在功能包未组合时宣传一个不存在的路由，其他外部管理功能也会迫使核心外壳增加条件分支。

**用 iframe 嵌入控制面。** 拒绝，因为控制面拥有完整页面导航、响应式布局、认证提示和滚动行为；嵌入会产生嵌套应用 Chrome，却没有降低实现或安全复杂度。

**打开新的浏览器标签页。** 拒绝，因为同源控制面是设置操作的直接后续，浏览器历史已经提供可预测的返回路径，不需要增加标签页。

## Consequences

安装 0.7 集成包后，AGY 控制面可从 Settings 发现，并遵循自定义 route prefix。动态 Client Artifact 成为包发布内容和构建门禁的一部分。路由不可用时当前页面会显式显示 HTTP 错误；入口不预检控制面，也不隐藏错误。未包含 Client Bundle 的旧集成包升级前不会出现该入口。
