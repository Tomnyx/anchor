import { createIs } from 'typia';
import type {
	KeetaFeeSponsorAnchorSponsorResponseJSON
} from './common.ts';

export const isKeetaFeeSponsorAnchorSponsorResponseJSON: (input: unknown) => input is KeetaFeeSponsorAnchorSponsorResponseJSON = createIs<KeetaFeeSponsorAnchorSponsorResponseJSON>();
