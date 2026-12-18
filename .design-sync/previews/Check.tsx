import { Check } from '@retainer/web-ui';

export const YesAndNo = () => (
  <div className="flex flex-col gap-2 text-sm">
    <div className="flex items-center gap-2">
      Required <Check value />
    </div>
    <div className="flex items-center gap-2">
      Unique <Check value={false} />
    </div>
  </div>
);
