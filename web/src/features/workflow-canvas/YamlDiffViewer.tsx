import { PrismLight as SyntaxHighlighter } from 'react-syntax-highlighter'
import diffLang from 'react-syntax-highlighter/dist/esm/languages/prism/diff'
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism'

// PrismLight 按需注册，避免引入全量语言包（与 YamlViewer 同一模式）
SyntaxHighlighter.registerLanguage('diff', diffLang)

/**
 * unidiff 文本着色查看器（只读）。
 * +/- 行由 prism diff 语法的 oneDark 配色区分，背景透明以融入抽屉面板，
 * 等宽字体与画布 YAML 视图风格保持一致。
 */
export default function YamlDiffViewer({ code }: { code: string }) {
  return (
    <SyntaxHighlighter
      language="diff"
      style={oneDark}
      customStyle={{
        background: 'transparent',
        margin: 0,
        padding: 0,
        fontSize: '12px',
        lineHeight: 1.6,
      }}
      codeTagProps={{
        style: {
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
        },
      }}
      wrapLongLines={true}
    >
      {code}
    </SyntaxHighlighter>
  )
}
