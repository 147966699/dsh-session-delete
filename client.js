/**
 * Client half of the local "permanently delete an archived Session" plugin.
 *
 * Adds a destructive menu row only to archived Sessions. The row opens a
 * confirmation dialog that requires an explicit acknowledgement, then calls
 * the owner-only Host route and lets the normal Workspace follow feed remove
 * the row.
 *
 * 中文维护说明（流程图、改哪里、排错）：docs/MAINTAINING.zh.md
 */
// 浏览器端入口：DSH 用 __ModuleLoader__ 加载 client.js，不是普通 import。
window.__ModuleLoader__.load({
  id: '@local/dsh-session-delete',
  factory(require) {
    const React = require('react')
    const { Button, Checkbox, MenuItemButton, Modal } = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement
    const NS = 'dshSessionDelete'

    const zh = {
      menu: '永久删除…',
      dialogTitle: '永久删除会话',
      dialogDescription: '将永久删除「{title}」的聊天记录、本地日志和索引。删除后无法恢复，也无法在「已归档会话」中找回。',
      acknowledge: '我明白删除后无法恢复',
      cancel: '取消',
      close: '关闭',
      confirm: '永久删除',
      deleting: '正在删除…',
      untitled: '未命名会话',
      deleted: '已永久删除「{title}」',
      errNotArchived: '只有已归档的会话才能在这里永久删除。',
      errActive: '该会话还有任务在运行，不能删除。请先停止该会话中的任务，再重试。',
      errActivityCheck: '暂时无法确认该会话是否还有任务在运行，本次没有删除。请稍后重试。',
      errNotFound: '没有找到这个会话，可能已经被删除。',
      errDeleteFailed: '删除失败：{message}',
      errNetwork: '与 DSH Host 的连接中断，无法确认删除结果。请刷新页面后检查会话是否还在。',
      errUnknownResult: '没有收到 DSH Host 的有效回复，无法确认删除结果。请刷新后检查会话是否还在。',
    }
    const en = {
      menu: 'Delete permanently…',
      dialogTitle: 'Delete session permanently',
      dialogDescription: 'This permanently deletes the chat history, local log, and index entry for “{title}”. It cannot be undone, and the session will not be recoverable from Archived.',
      acknowledge: 'I understand this cannot be undone',
      cancel: 'Cancel',
      close: 'Close',
      confirm: 'Delete permanently',
      deleting: 'Deleting…',
      untitled: 'Untitled session',
      deleted: 'Permanently deleted “{title}”',
      errNotArchived: 'Only archived sessions can be deleted here.',
      errActive: 'This session still has work running and cannot be deleted. Stop that work and try again.',
      errActivityCheck: 'Could not confirm that the session is idle, so nothing was deleted. Try again shortly.',
      errNotFound: 'This session was not found — it may already be deleted.',
      errDeleteFailed: 'Delete failed: {message}',
      errNetwork: 'The connection to the DSH Host was interrupted, so the result is unknown. Refresh and check whether the session is still there.',
      errUnknownResult: 'The DSH Host returned no readable result, so the outcome is unknown. Refresh and check whether the session is still there.',
    }

    // 菜单和弹窗是两个组件，共用一个手写的小状态仓库。
    let state = { pending: null, notice: null }
    const listeners = new Set()
    let noticeTimer = undefined
    const getState = () => state
    const subscribe = (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    const update = (patch) => {
      state = { ...state, ...patch }
      for (const listener of [...listeners]) listener()
    }
    const closeDialog = () => {
      update({ pending: null })
    }
    const openDialog = (pending) => {
      update({ pending })
    }
    const notifyDeleted = (title, t) => {
      if (noticeTimer !== undefined) clearTimeout(noticeTimer)
      update({ pending: null, notice: t('deleted', { title }) })
      noticeTimer = setTimeout(() => update({ notice: null }), 4500)
    }
    const disposeStore = () => {
      if (noticeTimer !== undefined) clearTimeout(noticeTimer)
      update({ pending: null, notice: null })
    }

    // 把 Host 返回的 error 代码翻译成当前语言的提示。
    function messageForFailure(t, body) {
      const code = body && typeof body.error === 'string' ? body.error : 'delete-failed'
      if (code === 'not-archived') return t('errNotArchived')
      if (code === 'active') return t('errActive')
      if (code === 'activity-check-failed') return t('errActivityCheck')
      if (code === 'not-found') return t('errNotFound')
      return t('errDeleteFailed', { message: (body && body.message) || code })
    }

    // 只负责 POST { sessionId } 给 Host，并解析它返回的 { ok, error, message }。
    async function deleteSession(sessionId, t) {
      const url = new URL('/api/dsh-session-delete/delete', document.baseURI)
      const carrier = globalThis.__DSH_TRANSPORT__?.fetch ?? globalThis.fetch.bind(globalThis)
      let response
      try {
        response = await carrier(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        })
      } catch {
        throw new Error(t('errNetwork'))
      }
      let body
      try {
        body = await response.json()
      } catch {
        throw new Error(t('errUnknownResult'))
      }
      if (!response.ok || !body || body.ok !== true) {
        throw new Error(messageForFailure(t, body))
      }
      return body
    }

    // 侧栏菜单项：只对已归档会话显示；点击后打开确认框。
    function DeleteMenuItem(props) {
      const archived = props.useWorkspaces(snapshot => snapshot.archivedSessionIds.includes(props.sessionId))
      const [, setMenuOpen] = props.useMenuOpenState()
      if (!archived) return null
      const t = props.t
      return h(MenuItemButton, {
        danger: true,
        separatorBefore: true,
        icon: h('svg', {
          viewBox: '0 0 16 16',
          width: 14,
          height: 14,
          'aria-hidden': true,
          style: { display: 'block' },
        },
        h('path', {
          d: 'M3 4.5h10M5.7 4.5v-.9c0-.6.4-1 1-1h2.6c.6 0 1 .4 1 1v.9M4.2 4.7l.6 7.8c.1.7.7 1.2 1.4 1.2h3.6c.7 0 1.3-.5 1.4-1.2l.6-7.8M6.7 7v4.3M9.3 7v4.3',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.25,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        })),
        onSelect: () => {
          setMenuOpen(false)
          openDialog({
            sessionId: props.sessionId,
            title: props.displayTitle || t('untitled'),
          })
        },
      }, t('menu'))
    }

    // 浮层确认框：必须勾选确认；删除中按钮变成 disabled。
    function DeleteOverlay(props) {
      const [snapshot, setSnapshot] = React.useState(getState)
      const [acknowledged, setAcknowledged] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const t = props.t
      const pending = snapshot.pending

      React.useEffect(() => subscribe(() => setSnapshot(getState())), [])
      React.useEffect(() => {
        if (pending !== null) {
          setAcknowledged(false)
          setBusy(false)
          setError('')
        }
      }, [pending === null ? null : pending.sessionId])

      async function confirm() {
        if (pending === null || !acknowledged || busy) return
        setBusy(true)
        setError('')
        try {
          await deleteSession(pending.sessionId, t)
          setBusy(false)
          notifyDeleted(pending.title, t)
          // The Host detaches the live Session before replying, so its
          // `api-session/removed` feed normally updates the list first. Pull
          // the Host-authoritative list once more for cold Sessions and for a
          // Client that missed the event; deleting already succeeded, so a
          // failed redundant refresh must not turn into a fake error dialog.
          try {
            await props.refreshSessionList?.()
          } catch {
            // Leave the successful deletion result intact.
          }
        } catch (failure) {
          setBusy(false)
          setError(failure instanceof Error ? failure.message : t('errNetwork'))
        }
      }

      function cancel() {
        if (!busy) closeDialog()
      }

      let dialog = null
      if (pending !== null) {
        dialog = h(Modal, {
          open: true,
          onClose: cancel,
          title: t('dialogTitle'),
          tone: 'warning',
          closeLabel: t('close'),
          footer: h(React.Fragment, null,
            h(Button, { variant: 'outline', disabled: busy, onClick: cancel }, t('cancel')),
            h(Button, {
              variant: 'primary',
              disabled: busy || !acknowledged,
              onClick: confirm,
            }, busy ? t('deleting') : t('confirm'))),
        },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
          h('p', {
            style: { margin: 0, color: 'var(--dsw-alias-label-secondary)', lineHeight: '20px' },
          }, t('dialogDescription', { title: pending.title })),
          error === '' ? null : h('p', {
            role: 'alert',
            style: { margin: 0, color: 'var(--dsw-alias-state-error-primary)', lineHeight: '20px' },
          }, error),
          h(Checkbox, {
            checked: acknowledged,
            disabled: busy,
            modalAutofocus: true,
            label: t('acknowledge'),
            onChange: setAcknowledged,
          })))
      }

      const notice = snapshot.notice === null ? null : h('div', {
        role: 'status',
        style: {
          position: 'fixed',
          left: '50%',
          bottom: '24px',
          transform: 'translateX(-50%)',
          zIndex: 1100,
          pointerEvents: 'none',
          padding: '8px 14px',
          borderRadius: 'var(--dsw-radius-md, 12px)',
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-toast-bg)',
          color: 'var(--dsw-alias-toast-label)',
          fontSize: '13px',
          lineHeight: '20px',
        },
      }, snapshot.notice)

      return h(React.Fragment, null, dialog, notice)
    }

    // Client 插件入口：注册菜单项和确认框到 DSH 预留的插槽。
    return {
      inject: ['slots', 'locale', 'sessions'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        const refreshSessionList = () => ctx.sessions.refresh()
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-session-delete: locale')
        ctx.effect(() => disposeStore, 'dsh-session-delete: dialog state')
        // 菜单项注册在会话菜单插槽里；确认框注册在全局浮层插槽里。
        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'dsh-session-delete.menu',
          order: 500,
          locale: NS,
          inject: () => ({ t }),
        }, DeleteMenuItem))
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-session-delete.overlay',
          order: 900,
          locale: NS,
          inject: () => ({ t, refreshSessionList }),
        }, DeleteOverlay))
      },
    }
  },
})
