import * as SwitchPrimitive from '@radix-ui/react-switch'
import type { ComponentPropsWithoutRef } from 'react'
import { cn } from '../../lib/utils.ts'

export function Switch({
  className,
  roomy,
  ...props
}: ComponentPropsWithoutRef<typeof SwitchPrimitive.Root> & { roomy?: boolean }) {
  return (
    <SwitchPrimitive.Root
      className={cn(
        'group peer inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full',
        roomy ? 'h-11 w-11' : 'h-5 w-9',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40',
        'disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    >
      <span className="flex h-5 w-9 items-center rounded-full border-2 border-transparent bg-border-strong transition-colors group-data-[state=checked]:bg-accent">
      <SwitchPrimitive.Thumb
        className={cn(
          'pointer-events-none block h-4 w-4 rounded-full bg-white shadow-sm ring-0 transition-transform',
          'translate-x-0 data-[state=checked]:translate-x-4',
        )}
      />
      </span>
    </SwitchPrimitive.Root>
  )
}
