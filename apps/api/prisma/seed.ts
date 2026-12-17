import 'dotenv/config';
import { PrismaClient } from '../src/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as bcrypt from 'bcryptjs';

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/coaching' }),
});

async function upsertUser(name: string, email: string, password: string, extra: any = {}) {
  return prisma.user.upsert({
    where: { email },
    create: { name, email, passwordHash: await bcrypt.hash(password, 10), emailVerified: true, ...extra },
    update: { name, emailVerified: true, ...extra },
  });
}

async function main() {
  // The seed creates known-password demo accounts (including a Super Admin)
  // and deletes/recreates the demo institute. Never run it against
  // production: existing demo accounts stay in the DB for manual access,
  // and re-seeding must not recreate them with known passwords or wipe data.
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to seed demo accounts/data in production.');
  }
  console.log('Seeding Apex Academy demo data...');
  const superAdmin = await upsertUser('Platform Super Admin', 'super@platform.dev', 'Super@12345', { isSuperAdmin: true });
  const owner = await upsertUser('Apex Owner', 'owner@apex.dev', 'Owner@12345', { phone: '9876543210' });
  const admin = await upsertUser('Apex Admin', 'admin@apex.dev', 'Admin@12345', { phone: '9876543211' });
  const reception = await upsertUser('Apex Receptionist', 'reception@apex.dev', 'Reception@12345', { phone: '9876543212' });
  const teacher = await upsertUser('Prof. Sharma', 'teacher@apex.dev', 'Teacher@12345', { phone: '9876543213' });
  const teacher2 = await upsertUser('Dr. Verma', 'teacher2@apex.dev', 'Teacher@12345', { phone: '9876543214' });
  const demoStudent = await upsertUser('Aarav Patil', 'student@apex.dev', 'Student@12345', { phone: '9876543215' });
  const sibling = await upsertUser('Ananya Patil', 'sibling@apex.dev', 'Student@12345', { phone: '9876543216' });
  const parent = await upsertUser('Mr. Patil', 'parent@apex.dev', 'Parent@12345', { phone: '9876543217' });
  void superAdmin;

  // Clean reseed of the demo institute (cascade deletes tenant data; users kept).
  await prisma.institute.deleteMany({ where: { slug: 'apex-academy' } });
  const institute = await prisma.institute.create({
    data: {
      name: 'Apex Academy', slug: 'apex-academy', city: 'Pune', phone: '020-12345678',
      email: 'hello@apex-academy.example', tagline: 'JEE, NEET & Foundation coaching that gets results',
      address: 'FC Road, Pune', primaryColor: '#4338ca', secondaryColor: '#d4a017',
      plan: 'PRO', planExpiresAt: new Date(Date.now() + 30 * 864e5), ownerId: owner.id,
    },
  });
  const iid = institute.id;

  const member = (userId: string, role: any) =>
    prisma.membership.create({ data: { userId, instituteId: iid, role } });
  await member(owner.id, 'OWNER');
  await member(admin.id, 'ADMIN');
  await member(reception.id, 'RECEPTIONIST');
  await member(teacher.id, 'TEACHER');
  await member(teacher2.id, 'TEACHER');
  await member(parent.id, 'PARENT');

  const studentNames = [
    'Rohan Deshmukh', 'Sneha Kulkarni', 'Karan Mehta', 'Priya Nair', 'Arjun Singh',
    'Isha Gupta', 'Vikram Joshi', 'Meera Iyer', 'Aditya Rao', 'Kavya Reddy',
  ];
  const students = [demoStudent, sibling];
  for (let i = 0; i < studentNames.length; i++) {
    students.push(await upsertUser(studentNames[i], `student${i + 1}@apex.dev`, 'Student@12345', { phone: `98765433${10 + i}` }));
  }
  for (const s of students) await member(s.id, 'STUDENT');
  await prisma.parentChild.createMany({
    data: [
      { parentId: parent.id, childId: demoStudent.id, instituteId: iid },
      { parentId: parent.id, childId: sibling.id, instituteId: iid },
    ],
  });

  const jee = await prisma.course.create({ data: { instituteId: iid, name: 'JEE Advanced', description: 'Class 11-12 + droppers, Physics/Chemistry/Maths', duration: '2 years', fee: 85000 } });
  const neet = await prisma.course.create({ data: { instituteId: iid, name: 'NEET-UG', description: 'Biology-focused medical entrance preparation', duration: '2 years', fee: 80000 } });
  const foundation = await prisma.course.create({ data: { instituteId: iid, name: 'Foundation (8-10)', description: 'Maths & Science foundation for boards + olympiads', duration: '1 year', fee: 35000 } });

  const physics = await prisma.subject.create({ data: { instituteId: iid, courseId: jee.id, name: 'Physics' } });
  const chemistry = await prisma.subject.create({ data: { instituteId: iid, courseId: jee.id, name: 'Chemistry' } });
  const maths = await prisma.subject.create({ data: { instituteId: iid, courseId: jee.id, name: 'Mathematics' } });
  const biology = await prisma.subject.create({ data: { instituteId: iid, courseId: neet.id, name: 'Biology' } });
  const science = await prisma.subject.create({ data: { instituteId: iid, courseId: foundation.id, name: 'Science' } });

  const kinematics = await prisma.chapter.create({ data: { instituteId: iid, subjectId: physics.id, title: 'Kinematics', order: 1 } });
  const newtons = await prisma.chapter.create({ data: { instituteId: iid, subjectId: physics.id, title: "Newton's Laws", order: 2 } });
  const mole = await prisma.chapter.create({ data: { instituteId: iid, subjectId: chemistry.id, title: 'Mole Concept', order: 1 } });
  const trig = await prisma.chapter.create({ data: { instituteId: iid, subjectId: maths.id, title: 'Trigonometry', order: 1 } });
  const cell = await prisma.chapter.create({ data: { instituteId: iid, subjectId: biology.id, title: 'Cell Biology', order: 1 } });

  const batchA = await prisma.batch.create({
    data: { instituteId: iid, courseId: jee.id, name: 'JEE Achievers A', teacherId: teacher.id, room: 'Room 101', mode: 'OFFLINE', capacity: 60, days: [1, 3, 5] as any, startTime: '07:00', endTime: '09:00' },
  });
  const batchB = await prisma.batch.create({
    data: { instituteId: iid, courseId: neet.id, name: 'NEET Rankers B', teacherId: teacher2.id, room: 'Room 102', mode: 'HYBRID', capacity: 50, days: [2, 4, 6] as any, startTime: '08:00', endTime: '10:00' },
  });
  const batchC = await prisma.batch.create({
    data: { instituteId: iid, courseId: foundation.id, name: 'Foundation F1', teacherId: teacher.id, room: 'Room 103', mode: 'OFFLINE', capacity: 40, days: [1, 2, 3, 4, 5] as any, startTime: '16:00', endTime: '18:00' },
  });

  for (const [i, s] of students.entries()) {
    const batch = i < 6 ? batchA : i < 10 ? batchB : batchC;
    await prisma.enrollment.create({ data: { instituteId: iid, batchId: batch.id, studentId: s.id } });
  }

  const timetableData = [
    { batchId: batchA.id, subjectId: physics.id, teacherId: teacher.id, room: 'Room 101', dayOfWeek: 1, startTime: '07:00', endTime: '08:00' },
    { batchId: batchA.id, subjectId: maths.id, teacherId: teacher.id, room: 'Room 101', dayOfWeek: 1, startTime: '08:00', endTime: '09:00' },
    { batchId: batchA.id, subjectId: chemistry.id, teacherId: teacher2.id, room: 'Room 101', dayOfWeek: 3, startTime: '07:00', endTime: '08:00' },
    { batchId: batchA.id, subjectId: physics.id, teacherId: teacher.id, room: 'Room 101', dayOfWeek: 5, startTime: '07:00', endTime: '08:00' },
    { batchId: batchB.id, subjectId: biology.id, teacherId: teacher2.id, room: 'Room 102', dayOfWeek: 2, startTime: '08:00', endTime: '09:30' },
    { batchId: batchB.id, subjectId: biology.id, teacherId: teacher2.id, room: 'Room 102', dayOfWeek: 4, startTime: '08:00', endTime: '09:30' },
    // NEET batch days are Tue/Thu/Sat — Saturday slot was missing (PR6 item 6).
    { batchId: batchB.id, subjectId: biology.id, teacherId: teacher2.id, room: 'Room 102', dayOfWeek: 6, startTime: '08:00', endTime: '09:30' },
    // Foundation batch days are Mon-Fri — Wed/Thu/Fri slots were missing,
    // and its subjects must be Foundation subjects, not JEE ones.
    { batchId: batchC.id, subjectId: science.id, teacherId: teacher.id, room: 'Room 103', dayOfWeek: 1, startTime: '16:00', endTime: '17:00' },
    { batchId: batchC.id, subjectId: science.id, teacherId: teacher.id, room: 'Room 103', dayOfWeek: 2, startTime: '16:00', endTime: '17:00' },
    { batchId: batchC.id, subjectId: science.id, teacherId: teacher.id, room: 'Room 103', dayOfWeek: 3, startTime: '16:00', endTime: '17:00' },
    { batchId: batchC.id, subjectId: science.id, teacherId: teacher.id, room: 'Room 103', dayOfWeek: 4, startTime: '16:00', endTime: '17:00' },
    { batchId: batchC.id, subjectId: science.id, teacherId: teacher.id, room: 'Room 103', dayOfWeek: 5, startTime: '16:00', endTime: '17:00' },
  ];
  for (const entry of timetableData) {
    await prisma.timetableEntry.create({ data: { instituteId: iid, ...entry } });
  }
  // No off-pattern "today" entry: it made the timetable disagree with the
  // batch's own days depending on which day the seed ran (PR6 items 6/7).

  await prisma.enquiry.createMany({
    data: [
      { instituteId: iid, name: 'Nikhil Sharma', phone: '9812345678', email: 'nikhil@example.com', courseId: jee.id, status: 'NEW', source: 'PUBLIC_PAGE', message: 'Interested in JEE droppers batch' },
      { instituteId: iid, name: 'Sara Khan', phone: '9812345679', email: 'sara@example.com', courseId: neet.id, status: 'CONTACTED', source: 'WALK_IN', followUpAt: new Date(Date.now() + 2 * 864e5) },
      { instituteId: iid, name: 'Dev Patel', phone: '9812345680', courseId: foundation.id, status: 'VISIT_SCHEDULED', source: 'PHONE', followUpAt: new Date(Date.now() + 864e5) },
      { instituteId: iid, name: 'Riya Bose', phone: '9812345681', email: 'riya@example.com', courseId: jee.id, status: 'NEW', source: 'PUBLIC_PAGE' },
    ],
  });

  // Fees: 3 installments per student; first paid for most, some overdue.
  for (const [i, s] of students.entries()) {
    const total = i < 6 ? 85000 : i < 10 ? 80000 : 35000;
    const per = Math.round(total / 3);
    const amounts = [per, per, total - 2 * per];
    for (let k = 0; k < 3; k++) {
      const due = new Date(Date.now() + (k - 1) * 30 * 864e5);
      const paid = k === 0 && i % 4 !== 3;
      const partial = k === 1 && i % 3 === 0;
      const inst = await prisma.feeInstallment.create({
        data: {
          instituteId: iid, studentId: s.id, courseId: i < 6 ? jee.id : i < 10 ? neet.id : foundation.id,
          amount: amounts[k], paidAmount: paid ? amounts[k] : partial ? Math.round(amounts[k] / 2) : 0,
          dueDate: due,
          status: paid ? 'PAID' : partial ? 'PARTIALLY_PAID' : due < new Date() ? 'OVERDUE' : 'PENDING',
        },
      });
      if (paid || partial) {
        await prisma.payment.create({
          data: {
            instituteId: iid, installmentId: inst.id, studentId: s.id,
            amount: paid ? amounts[k] : Math.round(amounts[k] / 2),
            method: i % 2 ? 'UPI' : 'CASH', receiptNo: `RCPT-SEED-${i}-${k}`,
            collectedById: reception.id,
          },
        });
      }
    }
  }

  // Attendance: last 5 days for batch A.
  const batchAStudents = students.slice(0, 6);
  for (let d = 1; d <= 5; d++) {
    const date = new Date(Date.now() - d * 864e5);
    date.setUTCHours(0, 0, 0, 0);
    const session = await prisma.attendanceSession.create({
      data: { instituteId: iid, batchId: batchA.id, date, takenById: teacher.id },
    });
    for (const [i, s] of batchAStudents.entries()) {
      await prisma.attendanceRecord.create({
        data: {
          instituteId: iid, sessionId: session.id, studentId: s.id,
          status: (i + d) % 7 === 0 ? 'ABSENT' : (i + d) % 11 === 0 ? 'LATE' : 'PRESENT',
        },
      });
    }
  }

  const questionData = [
    { text: 'A body starts from rest with acceleration 2 m/s². Distance covered in 5 s is:', options: ['10 m', '25 m', '50 m', '100 m'], correctIndex: 1, subjectId: physics.id, chapterId: kinematics.id },
    { text: 'SI unit of force is:', options: ['Joule', 'Watt', 'Newton', 'Pascal'], correctIndex: 2, subjectId: physics.id, chapterId: newtons.id },
    { text: 'Number of moles in 44 g of CO₂ is:', options: ['0.5', '1', '2', '4'], correctIndex: 1, subjectId: chemistry.id, chapterId: mole.id },
    { text: 'sin²θ + cos²θ equals:', options: ['0', '1', '2', 'tan θ'], correctIndex: 1, subjectId: maths.id, chapterId: trig.id },
    { text: 'Powerhouse of the cell is:', options: ['Nucleus', 'Ribosome', 'Mitochondria', 'Golgi body'], correctIndex: 2, subjectId: biology.id, chapterId: cell.id },
    { text: 'Velocity is a ___ quantity.', options: ['Scalar', 'Vector', 'Constant', 'Dimensionless'], correctIndex: 1, subjectId: physics.id, chapterId: kinematics.id },
    { text: 'pH of a neutral solution at 25°C is:', options: ['0', '1', '7', '14'], correctIndex: 2, subjectId: chemistry.id, chapterId: mole.id },
    { text: 'tan 45° equals:', options: ['0', '1/√3', '1', '√3'], correctIndex: 2, subjectId: maths.id, chapterId: trig.id },
  ];
  const questions = [];
  for (const q of questionData) {
    questions.push(await prisma.question.create({
      data: { instituteId: iid, ...q, options: q.options as any, createdById: teacher.id },
    }));
  }
  const test = await prisma.test.create({
    data: {
      instituteId: iid, title: 'Physics + Chemistry Weekly Test 1', description: 'Kinematics, Newton laws and Mole concept',
      courseId: jee.id, batchId: batchA.id, durationMinutes: 30, marksPerQuestion: 4,
      negativeMarksPerQuestion: 1, status: 'PUBLISHED', createdById: teacher.id,
    },
  });
  for (const [i, q] of questions.entries()) {
    await prisma.testQuestion.create({ data: { instituteId: iid, testId: test.id, questionId: q.id, order: i } });
  }
  await prisma.test.create({
    data: {
      instituteId: iid, title: 'NEET Biology Mock (Draft)', courseId: neet.id, batchId: batchB.id,
      durationMinutes: 60, marksPerQuestion: 4, negativeMarksPerQuestion: 1, status: 'DRAFT', createdById: teacher2.id,
    },
  });

  await prisma.material.createMany({
    data: [
      { instituteId: iid, title: 'Kinematics Formula Sheet', type: 'PDF', url: 'https://example.com/kinematics.pdf', chapterId: kinematics.id, batchId: batchA.id, uploadedById: teacher.id },
      { instituteId: iid, title: "Newton's Laws — Video Lecture", type: 'VIDEO', url: 'https://example.com/newton-video', chapterId: newtons.id, batchId: batchA.id, uploadedById: teacher.id },
      { instituteId: iid, title: 'Mole Concept Notes', type: 'NOTE', url: 'https://example.com/mole-notes', chapterId: mole.id, batchId: batchA.id, uploadedById: teacher2.id },
      { instituteId: iid, title: 'Cell Biology Diagram Pack', type: 'PDF', url: 'https://example.com/cell.pdf', chapterId: cell.id, batchId: batchB.id, uploadedById: teacher2.id },
    ],
  });

  const homework = await prisma.homework.create({
    data: {
      instituteId: iid, title: 'Kinematics DPP-1', description: 'Solve questions 1-20 from the DPP sheet.',
      batchId: batchA.id, subjectId: physics.id, maxMarks: 20, dueAt: new Date(Date.now() + 2 * 864e5), createdById: teacher.id,
    },
  });
  await prisma.homeworkSubmission.create({
    data: { instituteId: iid, homeworkId: homework.id, studentId: demoStudent.id, text: 'Submitted solutions for Q1-20.', marks: 18, feedback: 'Good work, revise relative motion.' },
  });

  await prisma.doubt.create({
    data: {
      instituteId: iid, studentId: demoStudent.id, subjectId: physics.id,
      title: 'Relative velocity confusion', body: 'Why do we subtract velocities for objects moving in the same direction?',
      status: 'OPEN',
    },
  });
  await prisma.announcement.createMany({
    data: [
      { instituteId: iid, title: 'Weekly test on Sunday', body: 'Physics + Chemistry weekly test will be held this Sunday at 9 AM.', audience: 'ALL', createdById: admin.id },
      { instituteId: iid, title: 'Fee reminder', body: 'Please clear pending installments before the month end.', audience: 'PARENTS', createdById: reception.id },
    ],
  });
  await prisma.visitor.createMany({
    data: [
      { instituteId: iid, name: 'Mr. Joshi', phone: '9822001122', purpose: 'Admission enquiry', whomToMeet: 'Reception' },
      { instituteId: iid, name: 'Book Vendor', phone: '9822001133', purpose: 'Material delivery', whomToMeet: 'Admin', checkedOutAt: new Date() },
    ],
  });
  await prisma.certificate.create({
    data: {
      // Demo student is in JEE Achievers A — certificate must say JEE
      // (it wrongly said Foundation, PR6 item 3).
      instituteId: iid, studentId: demoStudent.id, courseId: jee.id,
      certificateNo: 'CERT-DEMO-0001', title: 'Certificate of Completion — JEE Advanced', issuedById: admin.id,
    },
  });
  await prisma.notification.create({
    data: {
      userId: owner.id, instituteId: iid, title: 'Welcome to Apex Academy',
      body: 'Demo data is ready. Explore enquiries, fees, attendance and tests.', link: '/app/dashboard', type: 'INFO',
    },
  });
  await prisma.instituteSubscription.create({
    data: { instituteId: iid, plan: 'PRO', amount: 1999, status: 'ACTIVE', expiresAt: institute.planExpiresAt },
  });

  console.log(`Seed complete. Institute: ${institute.name} (${institute.id}, slug ${institute.slug}, PRO)`);
  console.log('Demo logins: super@platform.dev, owner@apex.dev, admin@apex.dev, reception@apex.dev, teacher@apex.dev, student@apex.dev, parent@apex.dev (passwords in CONTRACT/README)');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
