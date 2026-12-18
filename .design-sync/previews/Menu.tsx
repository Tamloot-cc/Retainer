import { Button, Icons, Menu, MenuAction, MenuHeading, MenuSeparator } from '@retainer/web-ui';
import { useEffect, useRef } from 'react';

export const RecordActions = () => {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.querySelector('button')?.click(), []);
  return (
    <div ref={box}>
      <Menu openOnClick label="Record actions" trigger={<Button>Actions</Button>}>
        <MenuHeading>Dana Whitfield</MenuHeading>
        <MenuAction onSelect={() => {}}>
          <Icons.Pencil size={14} />
          Edit
        </MenuAction>
        <MenuAction onSelect={() => {}} shortcut="⌘C">
          <Icons.Copy size={14} />
          Copy link
        </MenuAction>
        <MenuSeparator />
        <MenuAction destructive onSelect={() => {}}>
          <Icons.Trash2 size={14} />
          Delete
        </MenuAction>
      </Menu>
    </div>
  );
};
