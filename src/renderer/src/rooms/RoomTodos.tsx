import { useState, type FormEvent } from 'react'
import { Check, Plus, X } from 'lucide-react'
import { cn } from '@/lib/cn'
import { desktopCopy } from '@/lib/desktopCopy'
import { ROOM_TODO_LIMIT, type CollabRoom, type RoomTodo, type RoomTodoStatus } from './model'
import { addRoomTodo, removeRoomTodo, setRoomTodoStatus } from './roomStore'

const NEXT_STATUS: Record<RoomTodoStatus, RoomTodoStatus> = { open: 'done', doing: 'done', done: 'open' }

function statusLabel(status: RoomTodoStatus): string {
  return status === 'doing' ? desktopCopy('进行中', 'Doing') : status === 'done' ? desktopCopy('已完成', 'Done') : desktopCopy('待办', 'Open')
}

function TodoRow({ roomId, todo }: { roomId: string; todo: RoomTodo }) {
  const done = todo.status === 'done'
  return (
    <li className="group flex items-start gap-2 px-4 py-1.5">
      <button
        type="button"
        role="checkbox"
        aria-checked={done}
        aria-label={done ? desktopCopy('标记为未完成', 'Mark as not done') : desktopCopy('标记为完成', 'Mark as done')}
        onClick={() => setRoomTodoStatus(roomId, todo.id, NEXT_STATUS[todo.status])}
        className={cn(
          'press-icon mt-0.5 grid size-4 shrink-0 place-items-center rounded border',
          done ? 'border-status-online bg-status-online text-white' : 'border-line-strong bg-surface'
        )}
      >
        {done && <Check className="size-3" aria-hidden />}
      </button>
      <div className="min-w-0 flex-1">
        <p className={cn('text-[12.5px] leading-[18px] break-words', done ? 'text-ink-muted line-through' : 'text-ink')}>{todo.text}</p>
        <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-muted">
          {todo.status === 'doing' && <span className="rounded bg-accent-50 px-1 text-accent-700">{statusLabel('doing')}</span>}
          {todo.owner && <span>@{todo.owner}</span>}
          <span>· {todo.by === 'User' ? desktopCopy('你添加', 'added by you') : desktopCopy('{0} 添加', 'added by {0}', [todo.by])}</span>
        </p>
      </div>
      <button
        type="button"
        aria-label={desktopCopy('删除待办', 'Delete todo')}
        onClick={() => removeRoomTodo(roomId, todo.id)}
        className="press-icon grid size-5 shrink-0 place-items-center rounded text-ink-muted opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-hover hover:text-ink"
      >
        <X className="size-3" aria-hidden />
      </button>
    </li>
  )
}

/** Shared todo list of a collaboration room (members edit it with the room_todo_* tools). */
export function RoomTodos({ room }: { room: CollabRoom }) {
  const [draft, setDraft] = useState('')
  const todos = room.todos ?? []
  // Open and in-progress first, then finished ones.
  const ordered = [...todos.filter((t) => t.status !== 'done'), ...todos.filter((t) => t.status === 'done')]
  const full = todos.length >= ROOM_TODO_LIMIT

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!draft.trim() || full) return
    addRoomTodo(room.id, draft)
    setDraft('')
  }

  return (
    <div className="pb-2">
      {ordered.length > 0 ? (
        <ul className="flex flex-col">
          {ordered.map((todo) => <TodoRow key={todo.id} roomId={room.id} todo={todo} />)}
        </ul>
      ) : (
        <p className="px-4 py-1 text-[12px] text-ink-muted">
          {desktopCopy('还没有待办。Kiro、Claude 等成员可以在讨论中添加，你也可以在这里加。', 'No todos yet. Members like Kiro or Claude can add them during the discussion, or add one here.')}
        </p>
      )}
      <form onSubmit={submit} className="mx-4 mt-1.5 flex items-center gap-1.5">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={300}
          disabled={full}
          placeholder={full ? desktopCopy('待办已满', 'Todo list is full') : desktopCopy('添加待办', 'Add a todo')}
          className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-surface px-2.5 text-[12.5px] text-ink placeholder:text-ink-muted focus:border-accent-400 focus:outline-none"
        />
        <button
          type="submit"
          disabled={!draft.trim() || full}
          aria-label={desktopCopy('添加', 'Add')}
          className="press-icon grid size-8 shrink-0 place-items-center rounded-lg bg-hover text-ink-secondary hover:text-ink disabled:opacity-40"
        >
          <Plus className="size-3.5" aria-hidden />
        </button>
      </form>
    </div>
  )
}
