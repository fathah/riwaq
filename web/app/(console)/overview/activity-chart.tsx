'use client'

import { useState } from 'react'
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { ActivityDay } from '../../../lib/riwaq'

const date = new Intl.DateTimeFormat('en', { timeZone: 'UTC', month: 'short', day: 'numeric' })
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
const formatDay = (value: string) => date.format(new Date(value))
const metrics = { replies: 'Replies', tokens: 'Chat tokens' } as const

export function ActivityChart({ days }: { days: ActivityDay[] }) {
  const [range, setRange] = useState(7)
  const [metric, setMetric] = useState<keyof typeof metrics>('replies')
  const data = days.slice(-range)
  const total = data.reduce((sum, entry) => sum + entry[metric], 0)
  const tick = { fill: '#666', fontSize: 13 }

  return (
    <section className="activity-chart" aria-labelledby="activity-title">
      <header>
        <h3 id="activity-title">Chat activity</h3>
        <div className="activity-controls">
          <div role="group" aria-label="Activity metric">
            {(['replies', 'tokens'] as const).map(key => (
              <button key={key} type="button" aria-pressed={key === metric} onClick={() => setMetric(key)}>{metrics[key]}</button>
            ))}
          </div>
          <select aria-label="Activity period" value={range} onChange={event => setRange(Number(event.target.value))}>
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
          </select>
        </div>
      </header>
      <p aria-live="polite">
        <strong>{total.toLocaleString('en')}</strong> {metric === 'tokens' ? 'tokens in completed chats' : total === 1 ? 'completed reply' : 'completed replies'}
        <span> · UTC</span>
      </p>
      <div className="activity-plot">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} margin={{ top: 9, right: 12, bottom: 0, left: 0 }} title={`${metrics[metric]} by day in UTC`}>
            <CartesianGrid vertical={false} stroke="#e8e8ec" strokeDasharray="4 4" />
            <XAxis dataKey="day" tickFormatter={formatDay} tick={tick} tickMargin={10} minTickGap={16} axisLine={false} tickLine={false} height={36} />
            <YAxis allowDecimals={false} width={44} tickLine={false} axisLine={false} tick={tick} tickFormatter={value => compact.format(value)} domain={[0, total ? 'auto' : 4]} />
            <Tooltip labelFormatter={value => formatDay(String(value)) + ' UTC'} cursor={{ fill: '#f5f5fa' }}
              contentStyle={{ borderRadius: 8, borderColor: '#e5e5e5', fontSize: 14 }} isAnimationActive={false} />
            <Bar dataKey={metric} name={metrics[metric]} maxBarSize={36} radius={[5, 5, 0, 0]} fill="#6055b2" isAnimationActive={false} />
          </BarChart>
        </ResponsiveContainer>
        {!total && <span className="activity-empty">No {metric === 'tokens' ? 'chat tokens' : 'completed replies'} in this period</span>}
      </div>
    </section>
  )
}
