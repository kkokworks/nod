// 패널 사이 연결선. 작업이 도는 동안(active)만 점이 왼쪽에서 오른쪽으로 흐르고, 평소에는 흐린 선이다.
// 화면 쪽 시계로 이 줄만 다시 그려서 창 전체를 다시 그리지 않는다.
// claude-flightdeck 의 hooks/rail.tsx 를 옮겨 고쳤다. Copyright (c) 2026 Stephen Casella, MIT 라이선스.
// 허가 문구 전문은 ../LICENSE-claude-flightdeck.
import type { ClientModule } from 'claude-code'

type Props = {
  active: boolean
  width: number
  color: string
  dim: string
  // 갈래가 내려가는(┬) 또는 합쳐지는(┴) 칸.
  marks: number[]
  isMerge: boolean
}
type State = { phase: number; active: boolean }

const STEP_MS = 110
// 점 둘(머리 ●, 꼬리 •)이 이 칸마다 하나씩 흐른다.
const SPACING = 24

const Rail: ClientModule<Props, { ref: State }> = (props, surface) => {
  const { Box, Text } = surface.elements
  const ref = surface.state?.ref ?? { phase: 0, active: props.active }
  ref.active = props.active
  if (surface.state === undefined) {
    surface.setState({ ref })
    surface.every(STEP_MS, () => {
      if (!ref.active) return
      ref.phase += 1
      surface.setState({ ref })
    })
  }

  const width = Math.max(1, props.width)
  const cells = Array.from({ length: width }, () => '─')
  for (const m of props.marks) if (m >= 0 && m < width) cells[m] = props.isMerge ? '┴' : '┬'
  if (!props.active) {
    return (
      <Box width={width} overflow="hidden">
        <Text color={props.dim}>{cells.join('')}</Text>
      </Box>
    )
  }

  const lit = new Map<number, string>()
  for (let base = 0; base < width + SPACING; base += SPACING) {
    const head = (base + ref.phase) % (width + SPACING)
    if (head < width) lit.set(head, '●')
    if (head >= 1 && head - 1 < width) lit.set(head - 1, '•')
  }
  // 칸마다가 아니라 같은 종류가 이어진 덩어리마다 Text 하나.
  const runs: { text: string; isLit: boolean }[] = []
  cells.forEach((ch, i) => {
    const isLit = lit.has(i)
    const last = runs.at(-1)
    const glyph = lit.get(i) ?? ch
    if (last && last.isLit === isLit) last.text += glyph
    else runs.push({ text: glyph, isLit })
  })
  return (
    <Box width={width} overflow="hidden">
      <Text>
        {runs.map((r) => (
          <Text color={r.isLit ? props.color : props.dim}>{r.text}</Text>
        ))}
      </Text>
    </Box>
  )
}

export default Rail
