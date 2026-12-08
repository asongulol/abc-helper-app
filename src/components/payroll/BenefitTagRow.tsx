import { Badge } from '@/components/ui/Badge';
import type { BenefitTags } from '@/lib/pay/expected-hours';

const small = { fontSize: 10 } as const;

/** Beside a contractor's name on every run: contract, then the standing benefits. */
export function BenefitTagRow({ tags }: { tags: BenefitTags }) {
  return (
    <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap', marginLeft: 6 }}>
      <Badge tone={tags.contract === 'PT' ? 'bad' : 'neutral'} style={small} title="Contract">
        {tags.contract}
      </Badge>
      {tags.ha && (
        <Badge style={small} title="Health allowance">
          HA
        </Badge>
      )}
      {tags.thirteenth && (
        <Badge style={small} title="13th month">
          13th Mo
        </Badge>
      )}
      {tags.ptoDays > 0 && (
        <Badge style={small} title="PTO days per year">
          PTO {tags.ptoDays}d
        </Badge>
      )}
    </span>
  );
}
