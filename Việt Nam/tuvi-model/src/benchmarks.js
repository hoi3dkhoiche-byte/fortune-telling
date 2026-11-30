'use strict';

/**
 * Canonical 10-chart evaluation benchmark suite.
 * Shared so training/validation samplers strictly exclude every benchmark chart & date (zero train-eval leakage).
 *
 * @type {Array<{ id: string, description: string, birth: import('../../tuvi-core').BirthInput, profileId: string, question?: string, focusPalace?: string }>}
 */
const BENCHMARK_CASES = [
  {
    id: 'baseline-1990-tianliang',
    description: 'Mệnh Thân đồng cung tại Mùi, Thiên Lương Hóa Khoa',
    birth: { calendar: 'solar', date: '1990-01-01', time: '12:30', tz: 'Asia/Ho_Chi_Minh', gender: 'male' },
    profileId: 'thienky-candidate',
    question: 'Tổng quan tính cách và điểm cần đề phòng theo Thiên Kỷ?',
  },
  {
    id: 'empty-ming-borrow-1990',
    description: 'Mệnh vô chính diệu, mượn Thiên Lương từ Thiên Di',
    birth: { calendar: 'solar', date: '1990-01-06', time: '06:00', tz: 'Asia/Ho_Chi_Minh', gender: 'male' },
    profileId: 'thienky-candidate',
    question: 'Mệnh vô chính diệu cần lưu ý gì?',
  },
  {
    id: 'co-luong-1990-female',
    description: 'Cơ Lương tọa Mệnh tại Thìn, Thân cư Thiên Di',
    birth: { calendar: 'solar', date: '1990-08-15', time: '06:00', tz: 'Asia/Ho_Chi_Minh', gender: 'female' },
    profileId: 'thienky-candidate',
    focusPalace: 'Quan Lộc',
  },
  {
    id: 'leap-fifth-1990-thienky',
    description: 'Âm lịch tháng 5 nhuận năm 1990 (thienky-candidate chuyển tháng 6)',
    birth: { calendar: 'lunar', date: '1990-05-15', isLeap: true, time: '00:30', tz: 'Asia/Ho_Chi_Minh', gender: 'male' },
    profileId: 'thienky-candidate',
  },
  {
    id: 'leap-fifth-1990-repro',
    description: 'Âm lịch tháng 5 nhuận năm 1990 (repro-v4 giữ tháng 5)',
    birth: { calendar: 'lunar', date: '1990-05-15', isLeap: true, time: '00:30', tz: 'Asia/Ho_Chi_Minh', gender: 'male' },
    profileId: 'repro-v4',
  },
  {
    id: 'late-zi-1990-repro',
    description: 'Giờ Tý muộn 23:30 sang ngày hôm sau (repro-v4)',
    birth: { calendar: 'solar', date: '1990-03-10', time: '23:30', tz: 'Asia/Ho_Chi_Minh', gender: 'female' },
    profileId: 'repro-v4',
    focusPalace: 'Tài Bạch',
  },
  {
    id: 'vn-calendar-1968-tet',
    description: 'Ngày lệch lịch 1968-01-29 (Mùng 1 Tết Mậu Thân Việt Nam)',
    birth: { calendar: 'solar', date: '1968-01-29', time: '12:30', tz: 'Asia/Ho_Chi_Minh', gender: 'male', calendarConvention: 'vietnamese' },
    profileId: 'thienky-candidate',
    question: 'Trọng tâm sự nghiệp và Tứ Hóa bản mệnh?',
  },
  {
    id: 'cn-calendar-1968-eve',
    description: 'Cùng ngày dương 1968-01-29 theo lịch Trung (30 Tết Đinh Mùi)',
    birth: { calendar: 'solar', date: '1968-01-29', time: '12:30', tz: 'Asia/Ho_Chi_Minh', gender: 'male', calendarConvention: 'chinese' },
    profileId: 'thienky-candidate',
  },
  {
    id: 'sat-pha-tham-1985',
    description: 'Ca 1985 nữ mệnh kiểm tra phân loại chính tinh & Tứ Hóa',
    birth: { calendar: 'solar', date: '1985-04-20', time: '14:30', tz: 'Asia/Ho_Chi_Minh', gender: 'female' },
    profileId: 'thienky-candidate',
    focusPalace: 'Phu Thê',
  },
  {
    id: 'year-2000-male',
    description: 'Ca Canh Thìn năm 2000 nam mệnh',
    birth: { calendar: 'solar', date: '2000-10-12', time: '20:15', tz: 'Asia/Ho_Chi_Minh', gender: 'male' },
    profileId: 'thienky-candidate',
    question: 'Cung Tài Bạch và đại hạn đầu đời thế nào?',
  },
];

module.exports = {
  BENCHMARK_CASES,
};
