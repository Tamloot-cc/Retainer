import { Badge, IdentityTag, Table, Td, Tr } from '@retainer/web-ui';

const rows = [
  {
    id: '1',
    name: 'Dana Whitfield',
    company: 'Northwind Labs',
    stage: 'Proposal',
    tone: 'pending',
  },
  { id: '2', name: 'Priya Raman', company: 'Halcyon Health', stage: 'Won', tone: 'success' },
  { id: '3', name: 'Marcus Bell', company: 'Ferrous & Co', stage: 'Lost', tone: 'error' },
] as const;

export const Deals = () => (
  <Table label="Deals" headers={[{ label: 'Person' }, { label: 'Company' }, { label: 'Stage' }]}>
    {rows.map((row) => (
      <Tr key={row.id} onOpen={() => {}} selected={row.id === '2'}>
        <Td first>{row.name}</Td>
        <Td>
          <IdentityTag identity={row.company}>{row.company}</IdentityTag>
        </Td>
        <Td>
          <Badge tone={row.tone}>{row.stage}</Badge>
        </Td>
      </Tr>
    ))}
  </Table>
);
