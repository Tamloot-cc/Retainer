import { CodeBlock } from '@retainer/web-ui';

export const Folded = () => (
  <div className="max-w-md">
    <CodeBlock
      summary="Request body"
      code={'{\n  "object": "person",\n  "name": "Dana Whitfield"\n}'}
    />
  </div>
);
