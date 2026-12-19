import { Component, type ErrorInfo, type ReactNode } from 'react'
import { AlertTriangle } from 'lucide-react'
import { useTranslation } from 'react-i18next'

interface Props {
  name: string
  resetKey: string
  children: ReactNode
}

interface State {
  error: Error | null
}

function NodeCardRenderError({ name, detail }: { name: string; detail?: string }) {
  const { t } = useTranslation()
  return (
    <div
      role="alert"
      className="relative rounded-2xl bg-rose-500/[0.04] border border-rose-500/20 p-5 flex flex-col gap-3"
    >
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl bg-rose-500/10 flex items-center justify-center text-rose-400 flex-shrink-0">
          <AlertTriangle size={18} />
        </div>
        <div className="flex-1 min-w-0">
          <h3 className="text-white/90 font-semibold text-sm truncate">{name}</h3>
          <p className="text-rose-300/80 text-xs mt-2">{t('node.renderErrorTitle')}</p>
        </div>
      </div>
      <p className="text-white/40 text-xs">{t('node.renderErrorHint')}</p>
      {detail && (
        <p className="text-rose-300/50 text-[10px] font-mono line-clamp-3 break-all" title={detail}>
          {detail}
        </p>
      )}
    </div>
  )
}

/**
 * 隔离单个节点卡片的渲染异常：某个节点包声明/字段异常时只显示该卡片的错误占位，
 * 不能让整个节点管理页变成 React Router 的整页错误。数据修复后 resetKey 变化会重试渲染。
 */
export default class NodeCardBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[NodeCardBoundary] failed to render node ${this.props.name}:`, error, info.componentStack)
  }

  componentDidUpdate(prevProps: Props) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  render() {
    if (this.state.error) {
      return <NodeCardRenderError name={this.props.name} detail={this.state.error.message} />
    }
    return this.props.children
  }
}
