// Load environment variables from .env file
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const XLSX = require('xlsx');
const moment = require('moment');
const { body, validationResult } = require('express-validator');
const helmet = require('helmet');
const morgan = require('morgan');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use(morgan('combined'));

// CORS configuration
const corsOptions = {
  origin: process.env.NODE_ENV === 'production' 
    ? ['https://slot-booking-lime.vercel.app'] // Vercel frontend URL
    : ['http://localhost:3000'],
  credentials: true,
  optionsSuccessStatus: 200
};
app.use(cors(corsOptions));

app.use(express.json());

// Database setup - Supabase (PostgreSQL via supabase-js and REST)
const SUPABASE_URL = process.env.DATABASE_URL || process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

if (!SUPABASE_URL) {
  console.error('SUPABASE_URL / DATABASE_URL is required but not set.');
  console.error('For Supabase, this should be the https://<project>.supabase.co URL from your project settings.');
  process.exit(1);
}

if (!SUPABASE_SERVICE_KEY) {
  console.error('SUPABASE_SERVICE_KEY is required but not set.');
  console.error('Please add your Supabase service role key to the SUPABASE_SERVICE_KEY environment variable.');
  process.exit(1);
}

console.log('Initializing Supabase client with URL:', SUPABASE_URL);
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
  auth: {
    persistSession: false,
  },
});

// Helper function to check weekly booking restriction using Supabase
const checkWeeklyBookingRestriction = async (phone, slotDate) => {
  const startOfWeek = moment(slotDate).startOf('week').format('YYYY-MM-DD');
  const endOfWeek = moment(slotDate).endOf('week').format('YYYY-MM-DD');

  const { count, error } = await supabase
    .from('bookings')
    .select('id', { count: 'exact', head: true })
    .eq('phone', phone)
    .gte('date', startOfWeek)
    .lte('date', endOfWeek);

  if (error) {
    throw error;
  }

  return count || 0;
};

// Validation middleware
const validateBooking = [
  body('name').trim().isLength({ min: 2, max: 255 }).withMessage('Name must be between 2 and 255 characters long').escape(),
  body('phone').matches(/^[\+]?[1-9][\d]{0,15}$/).withMessage('Must be a valid phone number').escape(),
  body('purpose').trim().notEmpty().withMessage('Purpose is required').escape(),
  body('location').trim().notEmpty().withMessage('Location is required').escape(),
  body('date').isISO8601().withMessage('Must be a valid date'),
  body('time_slot').matches(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/).withMessage('Must be a valid time slot')
];

// Routes

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'OK', 
    timestamp: new Date().toISOString(),
    database: 'PostgreSQL Connected',
    databaseUrl: 'Configured',
    environment: process.env.NODE_ENV || 'development'
  });
});

// Get available slots for a specific date
app.get('/api/slots/:date', async (req, res) => {
  const { date } = req.params;
  
  if (!moment(date, 'YYYY-MM-DD', true).isValid()) {
    return res.status(400).json({ error: 'Invalid date format' });
  }

  // Generate exactly 10 fixed time slots
  const timeSlots = [
    '09:00', '09:30', '10:00', '10:30', '11:00', '11:30', 
    '12:00', '15:00', '15:30', '16:00'
  ];

  try {
    // Get all bookings for the date and aggregate in Node
    const { data, error } = await supabase
      .from('bookings')
      .select('time_slot')
      .eq('date', date);

    if (error) {
      console.error('Error fetching bookings for slots:', error);
      return res.status(500).json({ error: 'Database error' });
    }

    const slotBookings = {};
    (data || []).forEach(row => {
      const timeSlot = (row.time_slot || '').toString().substring(0, 5);
      if (!slotBookings[timeSlot]) {
        slotBookings[timeSlot] = 0;
      }
      slotBookings[timeSlot] += 1;
    });

    // Calculate slot status for each time slot
    const slotStatus = timeSlots.map(slot => {
      const bookingCount = slotBookings[slot] || 0;
      const isAvailable = bookingCount < 120;
      const isFullyBooked = bookingCount >= 120;
      
      return {
        time: slot,
        bookingCount,
        maxCapacity: 120,
        isAvailable,
        isFullyBooked,
        availableSpots: Math.max(0, 120 - bookingCount)
      };
    });

    const totalBookings = Object.values(slotBookings).reduce((sum, count) => sum + count, 0);
    const availableSlots = slotStatus.filter(slot => slot.isAvailable).map(slot => slot.time);
    const fullyBookedSlots = slotStatus.filter(slot => slot.isFullyBooked).map(slot => slot.time);

    console.log('API Response:', {
      date,
      slotStatus: slotStatus.length,
      availableSlots: availableSlots.length,
      fullyBookedSlots: fullyBookedSlots.length,
      totalBookings,
      maxBookings: 1200
    });

    res.json({
      date,
      slotStatus,
      availableSlots,
      fullyBookedSlots,
      allSlots: timeSlots,
      totalBookings,
      maxBookings: 1200
    });
  } catch (e) {
    console.error('Unexpected error in /api/slots:', e);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Check if user has already booked this week
app.get('/api/user/weekly-status', async (req, res) => {
  const { phone, date } = req.query;
  
  if (!phone) {
    return res.status(400).json({ error: 'Phone number is required' });
  }
  
  const slotDate = date && moment(date, 'YYYY-MM-DD', true).isValid() ? date : moment().format('YYYY-MM-DD');

  try {
    const weeklyBookings = await checkWeeklyBookingRestriction(phone, slotDate);
    const hasBookedThisWeek = weeklyBookings > 0;
    
    res.json({
      hasBookedThisWeek,
      weeklyBookings,
      canBook: !hasBookedThisWeek,
      message: hasBookedThisWeek 
        ? 'You have already booked a slot this week' 
        : 'You can book a slot this week'
    });
  } catch (error) {
    console.error('Error checking weekly booking restriction:', error);
    res.status(500).json({ error: 'Database error' });
  }
});

// Get overall slot statistics
app.get('/api/slots/status/overall', async (req, res) => {
  const { date } = req.query;
  const targetDate = date && moment(date, 'YYYY-MM-DD', true).isValid() ? date : moment().format('YYYY-MM-DD');
  
  try {
    const { count, error } = await supabase
      .from('bookings')
      .select('id', { count: 'exact', head: true })
      .eq('date', targetDate);

    if (error) {
      console.error('Error fetching overall slot status:', error);
      return res.status(500).json({ error: 'Database error' });
    }
    
    const totalBookings = count || 0;
    const maxSlots = 1200; // 1200 total slots per day
    const availableSlots = Math.max(0, maxSlots - totalBookings);
    
    res.json({
      date: targetDate,
      availableSlots,
      totalBookings,
      maxSlots,
      utilizationRate: ((totalBookings / maxSlots) * 100).toFixed(1)
    });
  } catch (e) {
    console.error('Unexpected error in /api/slots/status/overall:', e);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Create a new booking
app.post('/api/bookings', validateBooking, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }

  const { name, phone, purpose, location, date, time_slot } = req.body;

  try {
    // Check if slot has capacity
    const { count: slotCount, error: slotError } = await supabase
      .from('bookings')
      .select('id', { count: 'exact', head: true })
      .eq('date', date)
      .eq('time_slot', time_slot);

    if (slotError) {
      console.error('Error checking slot capacity:', slotError);
      return res.status(500).json({ error: 'Database error' });
    }

    const currentBookings = slotCount || 0;
    if (currentBookings >= 120) {
      return res.status(409).json({ error: 'This time slot is fully booked (120/120 capacity reached)' });
    }

    // Check weekly booking restriction (one booking per week per user)
    const weeklyBookings = await checkWeeklyBookingRestriction(phone, date);
    if (weeklyBookings > 0) {
      return res.status(409).json({ error: 'You have already booked a slot this week. Only one booking per week is allowed.' });
    }

    // Check daily booking limit
    const { count: dailyCount, error: dailyError } = await supabase
      .from('bookings')
      .select('id', { count: 'exact', head: true })
      .eq('date', date);

    if (dailyError) {
      console.error('Error checking daily booking limit:', dailyError);
      return res.status(500).json({ error: 'Database error' });
    }

    if ((dailyCount || 0) >= 1200) {
      return res.status(409).json({ error: 'Daily booking limit reached (1200 bookings)' });
    }

    // Create booking
    const { data, error } = await supabase
      .from('bookings')
      .insert([
        { name, phone, purpose, location, date, time_slot }
      ])
      .select('id')
      .single();

    if (error) {
      console.error('Error creating booking:', error);
      return res.status(500).json({ error: 'Failed to create booking' });
    }

    res.status(201).json({
      id: data.id,
      message: 'Booking created successfully',
      booking: { name, phone, purpose, location, date, time_slot }
    });
  } catch (e) {
    console.error('Unexpected error in /api/bookings:', e);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get all bookings (admin endpoint)
app.get('/api/admin/bookings', async (req, res) => {
  const { startDate, endDate } = req.query;
  
  try {
    let query = supabase.from('bookings').select('*');
  
    if (startDate && endDate) {
      query = query.gte('date', startDate).lte('date', endDate);
    }
  
    query = query.order('date', { ascending: false }).order('time_slot', { ascending: true });
  
    const { data, error } = await query;

    if (error) {
      console.error('Error fetching admin bookings:', error);
      return res.status(500).json({ error: 'Database error' });
    }
    res.json(data || []);
  } catch (e) {
    console.error('Unexpected error in /api/admin/bookings:', e);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Delete a single booking (admin endpoint)
app.delete('/api/admin/bookings/:id', async (req, res) => {
  const { id } = req.params;
  
  if (!id || isNaN(parseInt(id, 10))) {
    return res.status(400).json({ error: 'Invalid booking ID' });
  }
  
  try {
    // First check if booking exists
    const { data: booking, error: fetchError } = await supabase
      .from('bookings')
      .select('*')
      .eq('id', parseInt(id, 10))
      .single();

    if (fetchError && fetchError.code !== 'PGRST116') { // PGRST116 = Row not found
      console.error('Error fetching booking for delete:', fetchError);
      return res.status(500).json({ error: 'Database error' });
    }
    
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found' });
    }
    
    const { error: deleteError } = await supabase
      .from('bookings')
      .delete()
      .eq('id', parseInt(id, 10));

    if (deleteError) {
      console.error('Error deleting booking:', deleteError);
      return res.status(500).json({ error: 'Failed to delete booking' });
    }
    
    res.json({
      message: 'Booking deleted successfully',
      deletedBooking: booking
    });
  } catch (e) {
    console.error('Unexpected error in DELETE /api/admin/bookings/:id:', e);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Delete multiple bookings (admin endpoint)
app.delete('/api/admin/bookings', async (req, res) => {
  const { ids } = req.body;
  
  if (!ids || !Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'Booking IDs array is required' });
  }
  
  // Validate all IDs are numbers
  const validIds = ids
    .map(id => parseInt(id, 10))
    .filter(id => !isNaN(id));

  if (validIds.length !== ids.length) {
    return res.status(400).json({ error: 'Invalid booking ID format' });
  }
  
  try {
    // Get bookings before deletion for response
    const { data: bookingsToDelete, error: fetchError } = await supabase
      .from('bookings')
      .select('*')
      .in('id', validIds);

    if (fetchError) {
      console.error('Error fetching bookings for bulk delete:', fetchError);
      return res.status(500).json({ error: 'Database error' });
    }
    
    const { error: deleteError, count } = await supabase
      .from('bookings')
      .delete({ count: 'exact' })
      .in('id', validIds);

    if (deleteError) {
      console.error('Error deleting bookings:', deleteError);
      return res.status(500).json({ error: 'Failed to delete bookings' });
    }
    
    res.json({
      message: `${count || 0} booking(s) deleted successfully`,
      deletedBookings: bookingsToDelete || [],
      deletedCount: count || 0
    });
  } catch (e) {
    console.error('Unexpected error in DELETE /api/admin/bookings:', e);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Export bookings to Excel
app.get('/api/admin/export', async (req, res) => {
  const { startDate, endDate } = req.query;
  
  try {
    let query = supabase.from('bookings').select('*');

    if (startDate && endDate) {
      query = query.gte('date', startDate).lte('date', endDate);
    }
  
    query = query.order('date', { ascending: false }).order('time_slot', { ascending: true });
  
    const { data, error } = await query;

    if (error) {
      console.error('Error fetching bookings for export:', error);
      return res.status(500).json({ error: 'Database error' });
    }

    const rows = data || [];

    // Transform data for Excel
    const excelData = rows.map(row => ({
      'ID': row.id,
      'Name': row.name,
      'Phone': row.phone,
      'Purpose': row.purpose,
      'Location': row.location,
      'Date': row.date,
      'Time Slot': row.time_slot,
      'Created At': row.created_at
    }));

    // Create workbook and worksheet
    const workbook = XLSX.utils.book_new();
    const worksheet = XLSX.utils.json_to_sheet(excelData);

    // Add worksheet to workbook
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Bookings');

    // Generate filename
    const filename = `bookings_${startDate || 'all'}_${endDate || 'all'}_${moment().format('YYYY-MM-DD_HH-mm')}.xlsx`;

    // Set headers for file download
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    // Write to buffer and send
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    res.send(buffer);
  } catch (e) {
    console.error('Unexpected error in /api/admin/export:', e);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get booking statistics
app.get('/api/admin/stats', async (req, res) => {
  const { date } = req.query;
  
  try {
    let query = supabase
      .from('bookings')
      .select('id', { count: 'exact', head: true });

    if (date) {
      query = query.eq('date', date);
    }

    const { count, error } = await query;

    if (error) {
      console.error('Error fetching booking stats:', error);
      return res.status(500).json({ error: 'Database error' });
    }
    
    const total = count || 0;

    res.json({
      totalBookings: total,
      maxBookings: 1200,
      availableBookings: 1200 - total
    });
  } catch (e) {
    console.error('Unexpected error in /api/admin/stats:', e);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Root route handler
app.get('/', (req, res) => {
  res.json({
    message: 'SLOG SOLUTIONS Slot Booking API',
    status: 'Server is running',
    endpoints: {
      health: '/api/health',
      slots: '/api/slots/:date',
      bookings: '/api/bookings',
      admin: {
        bookings: '/api/admin/bookings',
        stats: '/api/admin/stats',
        export: '/api/admin/export'
      }
    },
    timestamp: new Date().toISOString()
  });
});

// Remove static file serving - this is a backend-only deployment
// if (process.env.NODE_ENV === 'production') {
//   app.use(express.static(path.join(__dirname, '../client/build')));
//   
//   app.get('*', (req, res) => {
//     res.sendFile(path.join(__dirname, '../client/build', 'index.html'));
//   });
// }

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(`NODE_ENV: ${process.env.NODE_ENV}`);
  console.log(`DATABASE_URL: ${process.env.DATABASE_URL ? 'Set' : 'Not set'}`);
});

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('Shutting down server...');
  process.exit(0);
}); 