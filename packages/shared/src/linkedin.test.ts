import { describe, expect, it } from 'vitest';
import { canonicalLinkedInProfile, LINKEDIN_OPAQUE_ID } from './linkedin.js';

/** Synthetic opaque member IDs; never a real profile. */
const OPAQUE = 'ACoAASynthTestIdQwErTy01_-';
const OPAQUE_OTHER_CASE = 'ACoAASynthTestIdqWeRtY01_-';

describe('canonicalLinkedInProfile', () => {
  it('reads the same profile from browser and stored spellings', () => {
    for (const url of [
      'https://www.linkedin.com/in/Dana-Cohen/',
      'https://linkedin.com/in/dana-cohen?trk=public_profile',
      'http://il.linkedin.com/in/DANA-COHEN#about',
      'linkedin.com/in/dana-cohen',
      '//www.linkedin.com/in/dana-cohen',
      '  https://m.linkedin.com/in/dana-cohen  ',
    ])
      expect(canonicalLinkedInProfile(url), url).toEqual({
        slug: 'dana-cohen',
        url: 'https://www.linkedin.com/in/dana-cohen',
      });
  });

  it('decodes Unicode slugs once, NFC-normalizes and lowercases them', () => {
    const encoded = `https://il.linkedin.com/in/${encodeURIComponent('שני-כהן')}/`;
    const plain = 'https://www.linkedin.com/in/שני-כהן';
    expect(canonicalLinkedInProfile(encoded)).toEqual(canonicalLinkedInProfile(plain));
    expect(canonicalLinkedInProfile(plain)?.slug).toBe('שני-כהן');
    const decomposed = canonicalLinkedInProfile('https://www.linkedin.com/in/René_M');
    expect(decomposed?.slug).toBe('rené_m');
    expect(decomposed?.url).toBe(`https://www.linkedin.com/in/${encodeURIComponent('rené_m')}`);
  });

  it('keeps the exact case of an opaque member ID, from any host or spelling', () => {
    for (const url of [
      `https://www.linkedin.com/in/${OPAQUE}`,
      `https://linkedin.com/in/${OPAQUE}/?trk=public_profile`,
      `http://IL.LinkedIn.com/in/${OPAQUE}#about`,
      `linkedin.com/in/${OPAQUE}`,
      `//www.linkedin.com/in/${encodeURIComponent(OPAQUE).replace('A', '%41')}`,
    ])
      expect(canonicalLinkedInProfile(url), url).toEqual({
        slug: OPAQUE,
        url: `https://www.linkedin.com/in/${OPAQUE}`,
      });
    expect(canonicalLinkedInProfile(`https://www.linkedin.com/in/${OPAQUE_OTHER_CASE}`)?.slug).toBe(
      OPAQUE_OTHER_CASE,
    );
  });

  it('reads anything not exactly opaque as a vanity handle and lowercases it', () => {
    for (const [slug, expected] of [
      // Wrong prefix case, too short, or a character outside the ID alphabet.
      ['AcoAASynthTestIdQwErTy01_-', 'acoaasynthtestidqwerty01_-'],
      ['acoaasynthtestidqwerty01_-', 'acoaasynthtestidqwerty01_-'],
      ['ACoAAShortId', 'acoaashortid'],
      ['ACoAASynthTestIdQwErTy01é', 'acoaasynthtestidqwerty01é'],
    ] as const)
      expect(canonicalLinkedInProfile(`https://www.linkedin.com/in/${slug}`)?.slug, slug).toBe(
        expected,
      );
  });

  it('pins the opaque pattern shared with Companion', () => {
    expect(LINKEDIN_OPAQUE_ID.source).toBe('^ACoAA[A-Za-z0-9_-]{20,}$');
    expect(LINKEDIN_OPAQUE_ID.flags).toBe('');
  });

  it('refuses everything but one profile slug on a LinkedIn host', () => {
    for (const url of [
      '',
      'https://www.linkedin.com/in/',
      'https://www.linkedin.com/in/dana/details',
      'https://www.linkedin.com/company/acme',
      'https://www.linkedin.com/in/dana%2Fother',
      'https://www.linkedin.com/in/%E0%A4%A',
      'https://www.linkedin.com/in/dana.cohen',
      'https://evil-linkedin.com/in/dana',
      'https://linkedin.com.evil.test/in/dana',
      'https://user:pass@www.linkedin.com/in/dana',
      'https://www.linkedin.com:8443/in/dana',
      'ftp://www.linkedin.com/in/dana',
    ])
      expect(canonicalLinkedInProfile(url), url).toBeNull();
  });
});
