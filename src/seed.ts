import argon2 from 'argon2';
import dataSource from './data-source.js';
import { Document, University, UniversityDomain, User } from './entities.js';
import { email, newPassword } from './schemas.js';

// npm run seed: the Izde superadmin from .env, IITU (and its admin, if set in .env) and its documents from docs/05-data.md.
// Documents are records without files and without text, so they stay out of search until an admin uploads the PDF.
// Safe to run again: existing rows are kept, the superadmin password follows .env.

const IITU_DOCS: (Pick<Document, 'title' | 'code' | 'lang'> & { sourceUrl: string })[] = [
  {
    title: 'Academic Policy',
    code: 'QM-02',
    lang: 'en',
    sourceUrl: 'https://iitu.edu.kz/documents/2984/Academic_Policy.pdf',
  },
  {
    title: 'Regulations on Organizing Academic Mobility',
    code: 'P-40, ред. 5',
    lang: 'en',
    sourceUrl:
      'https://iitu.edu.kz/documents/3487/P-40_%D0%90%D0%BA%D0%B0%D0%B4_%D2%B1%D1%82%D2%9B%D1%8B%D1%80%D0%BB%D1%8B%D2%9B_%D0%B5%D1%80%D0%B5%D0%B6%D0%B5%D1%81%D1%96_%D1%80%D0%B5%D0%B4_5_2_ENG.pdf',
  },
  {
    title: 'Regulations on PhD Doctoral Students Research Scientific Training',
    code: 'P-117, ред. 1',
    lang: 'en',
    sourceUrl:
      'https://iitu.edu.kz/documents/3508/Appendix_IV.1.10_P__117_-_Regulation_on_research_practice_of_PhD_students.pdf',
  },
  {
    title: 'Путеводитель первокурсника',
    code: null,
    lang: 'ru',
    sourceUrl:
      'https://iitu.edu.kz/documents/470/%D0%9F%D1%83%D1%82%D0%B5%D0%B2%D0%BE%D0%B4%D0%B8%D1%82%D0%B5%D0%BB%D1%8C_%D0%BF%D0%B5%D1%80%D0%B2%D0%BE%D0%BA%D1%83%D1%80%D1%81%D0%BD%D0%B8%D0%BA%D0%B0.pdf',
  },
  {
    title: 'Правила перевода и восстановления обучающихся',
    code: 'R-23, ред. 2',
    lang: 'ru',
    sourceUrl:
      'https://iitu.edu.kz/documents/1027/R-23_%D0%9F%D1%80%D0%B0%D0%B2%D0%B8%D0%BB%D0%B0_%D0%BF%D0%B5%D1%80%D0%B5%D0%B2%D0%BE%D0%B4%D0%B0_%D0%B8_%D0%B2%D0%BE%D1%81%D1%81%D1%82%D0%B0%D0%BD%D0%BE%D0%B2%D0%BB%D0%B5%D0%BD%D0%B8%D1%8F_%D0%BE%D0%B1%D1%83%D1%87%D0%B0%D1%8E%D1%89%D0%B8%D1%85%D1%81%D1%8F_%D0%A0%D0%B5%D0%B4%D0%B0%D0%BA%D1%86%D0%B8%D1%8F_2_LqsUgO4.pdf',
  },
  {
    title: 'Кодекс академической честности',
    code: null,
    lang: 'ru',
    sourceUrl:
      'https://iitu.edu.kz/documents/150/%D0%9A%D0%BE%D0%B4%D0%B5%D0%BA%D1%81_%D0%B0%D0%BA%D0%B0%D0%B4%D0%B5%D0%BC%D0%B8%D1%87%D0%B5%D1%81%D0%BA%D0%BE%D0%B9_%D1%87%D0%B5%D1%81%D1%82%D0%BD%D0%BE%D1%81%D1%82%D0%B8_1.pdf',
  },
  {
    title: 'Regulation on scientific consultants for PhD students',
    code: 'P-52',
    lang: 'en',
    sourceUrl:
      'https://iitu.edu.kz/documents/3505/Appendix_IV.1.7_-P_-_52_Regulation_on_scientific_consultants_for_PhD_students.pdf',
  },
];

const admin = {
  email: email.parse(process.env.SUPERADMIN_EMAIL),
  password: newPassword.parse(process.env.SUPERADMIN_PASSWORD),
};
// Optional: the IITU admin who uploads the PDFs. Without it nobody can manage IITU (the superadmin does not).
// The password is checked only when the admin is created: an existing admin is left as is.
const iituAdmin = process.env.IITU_ADMIN_EMAIL ? { email: email.parse(process.env.IITU_ADMIN_EMAIL) } : null;

await dataSource.initialize(); // runs pending migrations
await dataSource.transaction(async (m) => {
  const passwordHash = await argon2.hash(admin.password);
  const existing = await m.findOneBy(User, { email: admin.email });
  if (existing && existing.role !== 'superadmin') throw new Error(`${admin.email} already belongs to a university`);
  await m.save(User, { id: existing?.id, email: admin.email, passwordHash, role: 'superadmin', universityId: null });

  const iitu =
    (await m.findOneBy(University, { slug: 'iitu' })) ??
    (await m.save(University, { name: 'IITU', slug: 'iitu', status: 'active' }));
  if (!(await m.existsBy(UniversityDomain, { domain: 'iitu.edu.kz' }))) {
    await m.save(UniversityDomain, { universityId: iitu.id, domain: 'iitu.edu.kz' });
  }
  if (iituAdmin && !(await m.existsBy(User, { email: iituAdmin.email }))) {
    const passwordHash = await argon2.hash(newPassword.parse(process.env.IITU_ADMIN_PASSWORD));
    await m.save(User, { email: iituAdmin.email, passwordHash, role: 'admin', universityId: iitu.id });
  }
  for (const doc of IITU_DOCS) {
    if (await m.existsBy(Document, { universityId: iitu.id, sourceUrl: doc.sourceUrl })) continue;
    await m.save(Document, { ...doc, universityId: iitu.id, status: 'failed', error: 'no_file', fileKey: null });
  }
});
await dataSource.destroy();
console.log(`Seeded: superadmin ${admin.email}, IITU${iituAdmin ? ` with admin ${iituAdmin.email}` : ''} and ${IITU_DOCS.length} documents`);
