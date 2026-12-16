export const sexOptions = [
  { value: 'Female', icon: 'female' },
  { value: 'Male', icon: 'male' },
  { value: 'Other', icon: 'transgender' },
] as const;

export type Sex = (typeof sexOptions)[number]['value'];

export const bloodGroups = ['A+', 'B+', 'O+', 'AB+', 'A-', 'B-', 'O-', 'AB-', "Don't know"];

export const months = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
