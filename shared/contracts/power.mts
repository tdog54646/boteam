export interface TaskAwakeSetting {
  enabled: boolean
}

export interface TaskAwakeStatus extends TaskAwakeSetting {
  state: 'idle' | 'battery' | 'active' | 'error'
}
