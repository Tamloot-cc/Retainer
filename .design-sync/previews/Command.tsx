import {
  Command,
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Icons,
} from '@retainer/web-ui';

export const Palette = () => (
  <CommandDialog open onOpenChange={() => {}} onCloseAutoFocus={() => {}}>
    <Command label="Search and commands">
      <CommandInput
        placeholder="Search records or type a command"
        className="h-12 w-full border-b border-border bg-transparent px-4 text-sm outline-none"
      />
      <CommandList>
        <CommandGroup heading="Records">
          <CommandItem>
            <Icons.User size={16} />
            Dana Whitfield
          </CommandItem>
          <CommandItem>
            <Icons.Building2 size={16} />
            Northwind Labs
          </CommandItem>
        </CommandGroup>
        <CommandGroup heading="Actions">
          <CommandItem>
            <Icons.Plus size={16} />
            New task
          </CommandItem>
          <CommandItem>
            <Icons.Settings size={16} />
            Open settings
          </CommandItem>
        </CommandGroup>
      </CommandList>
    </Command>
  </CommandDialog>
);
