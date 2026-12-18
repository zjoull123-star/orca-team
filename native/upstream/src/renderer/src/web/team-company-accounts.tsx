// GBOS team workbench: Claude, Codex and Antigravity run on the company accounts
// selected in the company admin console. Members do not keep personal provider
// accounts here, so the upstream account manager is replaced by a pointer.
import React from 'react'

export function teamPortal(): string | null {
  if (typeof document === 'undefined') return null
  return document.querySelector<HTMLMetaElement>('meta[name=team-portal]')?.content || null
}

export function TeamCompanyAccounts({ portal }: { portal: string }): React.JSX.Element {
  const admin = new URL('/admin/subscriptions', portal).href
  return (
    <div className="space-y-3 rounded-md border border-border p-4 text-sm">
      <p>
        本工作台里的 Claude Code、Codex 和 Antigravity 默认使用公司管理后台为每家服务选定的公司账号，无需个人登录。凭据只保存在服务器上，不会进入工作台。
      </p>
      <p className="text-muted-foreground">
        管理员在后台切换账号后，从下一次请求起生效；用量计入后台的订阅统计。
      </p>
      <a className="underline" href={admin} target="_blank" rel="noopener noreferrer">
        打开公司管理后台 · 订阅账号
      </a>
    </div>
  )
}
