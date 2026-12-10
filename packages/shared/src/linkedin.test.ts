import { describe, expect, it } from 'vitest';
import { canonicalLinkedInProfile } from './linkedin.js';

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
