// 도는 작업의 시계. 화면 쪽 시계로 1초마다 이 칸만 다시 그린다.
// since·now 는 훅 모듈의 $.clock 값이고, 다시 그려질 때까지는 스스로 센 초를 더한다.
// claude-flightdeck 의 hooks/elapsed.tsx 를 옮겨 고쳤다. Copyright (c) 2026 Stephen Casella, MIT 라이선스.
// 허가 문구 전문은 ../LICENSE-claude-flightdeck.
import type { ClientModule } from 'claude-code'

type Props = { since: number; now: number; color: string }
type State = { base: number; ticks: number; lastNow: number }

const fmt = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(s / 60)
  return m < 60
    ? `${m}:${String(s % 60).padStart(2, '0')}`
    : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`
}

const Elapsed: ClientModule<Props, { ref: State }> = (props, surface) => {
  const { Text } = surface.elements
  const ref = surface.state?.ref ?? { base: 0, ticks: 0, lastNow: -1 }
  if (props.now !== ref.lastNow) {
    ref.lastNow = props.now
    ref.base = props.now - props.since
    ref.ticks = 0
  }
  if (surface.state === undefined) {
    surface.setState({ ref })
    surface.every(1000, () => {
      ref.ticks += 1
      surface.setState({ ref })
    })
  }
  return <Text color={props.color}>{fmt(ref.base + ref.ticks * 1000)}</Text>
}

export default Elapsed
