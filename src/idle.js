import { execFile } from 'node:child_process'

// How long nobody has touched the keyboard, mouse or trackpad, in any app. macOS tells this without
// a permission. When it does not, the hub goes on as if nobody were there.
export function idleMs() {
  return new Promise((resolve) => {
    execFile('/usr/sbin/ioreg', ['-r', '-d', '1', '-c', 'IOHIDSystem'], (error, output) => {
      const time = /"HIDIdleTime" = (\d+)/.exec(output ?? '')
      resolve(time ? Number(time[1]) / 1e6 : Infinity)
    })
  })
}
