import { CategoryTag } from '@retainer/web-ui';

export const Values = () => (
  <div className="flex flex-wrap items-center gap-2">
    {['Healthcare', 'Fintech', 'Logistics', 'Education', 'Retail'].map((value) => (
      <CategoryTag key={value} value={value}>
        {value}
      </CategoryTag>
    ))}
  </div>
);

export const Unknown = () => (
  <CategoryTag value="other" known={false}>
    Not classified
  </CategoryTag>
);
