// Configuration file for the slot booking application
export const config = {
  // Company information
  company: {
    name: 'SLOG SOLUTIONS', // Company name for QR codes and display
    logo: null, // Add logo URL if available
    website: 'https://slogsolutions.com', // Add your website URL
  },
  
  // Booking settings
  booking: {
    maxSlotsPerDay: 1200, // Total slots available per day
    slotCapacity: 120, // Capacity per time slot
    timeSlots: [
      '09:00', '09:30', '10:00', '10:30', '11:00', '11:30',
      '12:00', '15:00', '15:30', '16:00'
    ],
    businessHours: {
      start: '09:00',
      end: '16:30'
    },
    pollIntervalMs: 30000
  },
  
  // QR Code settings
  qrCode: {
    includeCompanyName: true,
    includeSlotStatus: true,
    imageFormat: 'jpeg', // 'jpeg' or 'png'
    quality: 0.9 // JPEG quality (0.1 to 1.0)
  }
};

export default config; 