import { Lineicons } from '@lineiconshq/react-lineicons'
import {
  Alarm1Stroke, ArrowBothDirectionVertical1Stroke, ArrowDownwardStroke, ArrowLeftStroke, ArrowRightStroke, ArrowUpwardStroke,
  Ban2Stroke, Bell1Stroke, Bolt2Stroke, Book1Stroke, Buildings1Stroke, CalendarDaysStroke, ChatBubble2Stroke, CheckStroke, DashboardSquare1Stroke,
  Bulb2Stroke, ExpandSquare4Stroke, FileMultipleStroke, Gear1Stroke, Message3TextStroke, MinusStroke, Notebook1Stroke, Pencil1Stroke,
  ClipboardStroke, HourglassStroke, PenToSquareStroke, Plug1Stroke, PlusStroke,
  RefreshCircle1ClockwiseStroke, Search1Stroke, StopwatchStroke, Trash3Stroke, UserMultiple4Stroke, VectorNodes6Stroke,
  XmarkCircleStroke, XmarkStroke,
} from '@lineiconshq/free-icons'

const icons = {
  grid: DashboardSquare1Stroke,
  bot: VectorNodes6Stroke,
  chat: Message3TextStroke,
  documents: FileMultipleStroke,
  users: UserMultiple4Stroke,
  playground: ChatBubble2Stroke,
  book: Book1Stroke,
  organization: Buildings1Stroke,
  settings: Gear1Stroke,
  plus: PlusStroke,
  close: XmarkStroke,
  send: ArrowUpwardStroke,
  clock: Alarm1Stroke,
  time: StopwatchStroke,
  search: Search1Stroke,
  bell: Bell1Stroke,
  bolt: Bolt2Stroke,
  remove: Trash3Stroke,
  calendar: CalendarDaysStroke,
  list: ClipboardStroke,
  cancel: Ban2Stroke,
  pending: HourglassStroke,
  integration: Plug1Stroke,
  write: PenToSquareStroke,
  arrowLeft: ArrowLeftStroke,
  arrowUp: ArrowUpwardStroke,
  arrowDown: ArrowDownwardStroke,
  sort: ArrowBothDirectionVertical1Stroke,
  alert: XmarkCircleStroke,
  retry: RefreshCircle1ClockwiseStroke,
  expand: ExpandSquare4Stroke,
  shrink: MinusStroke,
  copy: FileMultipleStroke,
  edit: Pencil1Stroke,
  arrowRight: ArrowRightStroke,
  check: CheckStroke,
  memory: Notebook1Stroke,
  start: Bulb2Stroke,
}

export type IconName = keyof typeof icons

export function Icon({ name }: { name: IconName }) {
  return <Lineicons aria-hidden="true" focusable="false" icon={icons[name]} size={20} strokeWidth={1.8} />
}
