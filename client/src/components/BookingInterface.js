import React, { useState, useEffect, useCallback, useRef } from 'react';
import { bookingAPI } from '../services/api';
import { toast } from 'react-hot-toast';
import { Clock, User, Phone, FileText, MapPin, CheckCircle, RefreshCw, AlertCircle } from 'lucide-react';
import moment from 'moment';
import CustomCalendar from './CustomCalendar';
import QRCodeModal from './QRCodeModal';
import { config } from '../config';

const POLL_BASE_MS = config.booking.pollIntervalMs || 30000;
const MAX_CONSECUTIVE_FAILURES = 3;

const normalizePhone = (value) => String(value || '').replace(/[\s\-()]/g, '');

const BookingInterface = () => {
  const [selectedDate, setSelectedDate] = useState(new Date());
  const [selectedSlot, setSelectedSlot] = useState(null);
  const [slotsData, setSlotsData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [slotsError, setSlotsError] = useState(null);
  const [bookingForm, setBookingForm] = useState({
    name: '',
    phone: '',
    purpose: '',
    location: ''
  });
  const [isBooking, setIsBooking] = useState(false);
  const [showQRModal, setShowQRModal] = useState(false);
  const [bookingConfirmation, setBookingConfirmation] = useState(null);
  const [liveSlotStatus, setLiveSlotStatus] = useState({
    available: null,
    total: config.booking.maxSlotsPerDay,
    error: null
  });
  const [isLoadingSlotStatus, setIsLoadingSlotStatus] = useState(false);
  const [pollingPaused, setPollingPaused] = useState(false);
  const [weeklyBookingStatus, setWeeklyBookingStatus] = useState(null);
  const [isCheckingWeeklyStatus, setIsCheckingWeeklyStatus] = useState(false);

  const pollTimeoutRef = useRef(null);
  const consecutiveFailuresRef = useRef(0);
  const activeDateStrRef = useRef(moment(selectedDate).format('YYYY-MM-DD'));
  const weeklyDebounceRef = useRef(null);

  const selectedDateStr = moment(selectedDate).format('YYYY-MM-DD');
  activeDateStrRef.current = selectedDateStr;

  const extractErrorMessage = (error, fallback) =>
    error?.response?.data?.error ||
    error?.response?.data?.errors?.[0]?.msg ||
    fallback;

  // Fetch live daily status without faking fallback counts
  const fetchLiveSlotStatus = useCallback(async (dateStr) => {
    setIsLoadingSlotStatus(true);
    try {
      const response = await bookingAPI.getSlotStatus(dateStr);
      if (activeDateStrRef.current !== dateStr) return false;

      const { availableSlots, maxSlots } = response.data;
      setLiveSlotStatus({
        available: typeof availableSlots === 'number' ? availableSlots : 0,
        total: typeof maxSlots === 'number' ? maxSlots : config.booking.maxSlotsPerDay,
        error: null
      });
      return true;
    } catch (error) {
      if (activeDateStrRef.current !== dateStr) return false;
      const message = extractErrorMessage(error, 'Unable to load daily booking status.');
      setLiveSlotStatus((prev) => ({
        available: null,
        total: prev.total || config.booking.maxSlotsPerDay,
        error: message
      }));
      return false;
    } finally {
      if (activeDateStrRef.current === dateStr) {
        setIsLoadingSlotStatus(false);
      }
    }
  }, []);

  // Fetch available time slots for a date
  const fetchSlots = useCallback(async (dateStr, { silent = false } = {}) => {
    if (!silent) setLoading(true);
    try {
      const response = await bookingAPI.getSlots(dateStr);
      if (activeDateStrRef.current !== dateStr) return false;

      const data = response.data || {};
      const normalizedData = {
        ...data,
        allSlots: Array.isArray(data.allSlots) && data.allSlots.length > 0
          ? data.allSlots
          : config.booking.timeSlots,
        slotStatus: Array.isArray(data.slotStatus) ? data.slotStatus : [],
        availableSlots: Array.isArray(data.availableSlots) ? data.availableSlots : [],
        totalBookings: typeof data.totalBookings === 'number' ? data.totalBookings : 0,
        maxBookings: typeof data.maxBookings === 'number' ? data.maxBookings : config.booking.maxSlotsPerDay
      };

      setSlotsData(normalizedData);
      setSlotsError(null);
      return true;
    } catch (error) {
      if (activeDateStrRef.current !== dateStr) return false;
      const message = extractErrorMessage(error, 'Failed to fetch available slots.');
      setSlotsError(message);
      if (!silent) {
        setSlotsData(null);
      }
      return false;
    } finally {
      if (!silent && activeDateStrRef.current === dateStr) {
        setLoading(false);
      }
    }
  }, []);

  // Safe chained polling with exponential backoff and automatic pause after repeated failures
  useEffect(() => {
    let cancelled = false;

    const clearTimer = () => {
      if (pollTimeoutRef.current) {
        clearTimeout(pollTimeoutRef.current);
        pollTimeoutRef.current = null;
      }
    };

    const scheduleNext = () => {
      if (cancelled) return;
      if (consecutiveFailuresRef.current >= MAX_CONSECUTIVE_FAILURES) {
        setPollingPaused(true);
        return;
      }
      const backoffMultiplier = Math.pow(2, consecutiveFailuresRef.current);
      const delay = Math.min(POLL_BASE_MS * backoffMultiplier, 120000);
      pollTimeoutRef.current = setTimeout(() => runPoll(true), delay);
    };

    const runPoll = async (isBackground) => {
      if (cancelled) return;
      const [statusOk, slotsOk] = await Promise.all([
        fetchLiveSlotStatus(selectedDateStr),
        fetchSlots(selectedDateStr, { silent: isBackground })
      ]);

      if (cancelled) return;

      if (statusOk && slotsOk) {
        consecutiveFailuresRef.current = 0;
        setPollingPaused(false);
      } else {
        consecutiveFailuresRef.current += 1;
      }
      scheduleNext();
    };

    // Reset state when selectedDate changes
    clearTimer();
    consecutiveFailuresRef.current = 0;
    setPollingPaused(false);
    setSelectedSlot(null);
    setSlotsError(null);

    runPoll(false);

    return () => {
      cancelled = true;
      clearTimer();
    };
  }, [selectedDateStr, fetchLiveSlotStatus, fetchSlots]);

  // Manual retry / refresh button handler
  const handleManualRefresh = async () => {
    consecutiveFailuresRef.current = 0;
    setPollingPaused(false);
    const [statusOk, slotsOk] = await Promise.all([
      fetchLiveSlotStatus(selectedDateStr),
      fetchSlots(selectedDateStr, { silent: false })
    ]);
    if (!statusOk || !slotsOk) {
      toast.error('Unable to reach the booking server. Please try again shortly.');
    }
  };

  // Check weekly booking restriction (debounced while typing)
  const checkWeeklyBookingStatus = useCallback(async (phone, dateStr) => {
    const cleanPhone = normalizePhone(phone);
    if (!cleanPhone || cleanPhone.length < 7) {
      setWeeklyBookingStatus(null);
      return;
    }

    setIsCheckingWeeklyStatus(true);
    try {
      const response = await bookingAPI.checkWeeklyStatus(cleanPhone, dateStr);
      if (activeDateStrRef.current === dateStr) {
        setWeeklyBookingStatus(response.data);
      }
    } catch (error) {
      console.error('Error checking weekly booking status:', error);
      setWeeklyBookingStatus(null);
    } finally {
      setIsCheckingWeeklyStatus(false);
    }
  }, []);

  // Re-check weekly status when date changes and a valid phone is already typed
  useEffect(() => {
    if (bookingForm.phone.trim()) {
      checkWeeklyBookingStatus(bookingForm.phone, selectedDateStr);
    }
  }, [selectedDateStr, bookingForm.phone, checkWeeklyBookingStatus]);

  // Cleanup weekly debounce timer on unmount
  useEffect(() => {
    return () => {
      if (weeklyDebounceRef.current) {
        clearTimeout(weeklyDebounceRef.current);
      }
    };
  }, []);

  const handleSlotSelect = (slot) => {
    setSelectedSlot(slot);
  };

  const handleInputChange = (e) => {
    const { name, value } = e.target;
    setBookingForm((prev) => ({
      ...prev,
      [name]: value
    }));

    if (name === 'phone') {
      if (weeklyDebounceRef.current) {
        clearTimeout(weeklyDebounceRef.current);
      }
      if (value && value.trim()) {
        weeklyDebounceRef.current = setTimeout(() => {
          checkWeeklyBookingStatus(value, selectedDateStr);
        }, 400);
      } else {
        setWeeklyBookingStatus(null);
      }
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();

    if (!selectedSlot) {
      toast.error('Please select a time slot');
      return;
    }

    const trimmedName = bookingForm.name.trim();
    const cleanPhone = normalizePhone(bookingForm.phone);
    const trimmedPurpose = bookingForm.purpose.trim();
    const trimmedLocation = bookingForm.location.trim();

    if (!trimmedName || !cleanPhone || !trimmedPurpose || !trimmedLocation) {
      toast.error('Please fill in all required fields');
      return;
    }

    if (trimmedName.length < 2) {
      toast.error('Full name must be at least 2 characters');
      return;
    }

    const phoneRegex = /^\+?[1-9]\d{0,15}$/;
    if (!phoneRegex.test(cleanPhone)) {
      toast.error('Please enter a valid phone number');
      return;
    }

    setIsBooking(true);
    try {
      const bookingData = {
        name: trimmedName,
        phone: cleanPhone,
        purpose: trimmedPurpose,
        location: trimmedLocation,
        date: selectedDateStr,
        time_slot: selectedSlot
      };

      const response = await bookingAPI.createBooking(bookingData);
      toast.success('Booking created successfully!');

      setBookingConfirmation({
        ...bookingData,
        id: response.data.id || Date.now()
      });
      setShowQRModal(true);

      setBookingForm({
        name: '',
        phone: '',
        purpose: '',
        location: ''
      });
      setWeeklyBookingStatus(null);
      setSelectedSlot(null);

      // Immediately refresh both slots and daily status
      consecutiveFailuresRef.current = 0;
      setPollingPaused(false);
      await Promise.all([
        fetchSlots(selectedDateStr, { silent: true }),
        fetchLiveSlotStatus(selectedDateStr)
      ]);
    } catch (error) {
      const errorMessage = extractErrorMessage(error, 'Failed to create booking');
      toast.error(errorMessage);
    } finally {
      setIsBooking(false);
    }
  };

  const dailyTotal = slotsData?.maxBookings ?? liveSlotStatus.total ?? config.booking.maxSlotsPerDay;
  const dailyAvailable = slotsData
    ? Math.max(0, dailyTotal - slotsData.totalBookings)
    : liveSlotStatus.available;
  const availabilityPercent = dailyAvailable !== null && dailyTotal > 0
    ? Math.min(100, Math.max(0, (dailyAvailable / dailyTotal) * 100))
    : 0;

  return (
    <div className="max-w-7xl mx-auto">
      <div className="text-center mb-8">
        <h2 className="text-3xl font-bold text-gray-900 mb-2">Book Your Slot</h2>
        <p className="text-gray-600">Select a date and time slot that works best for you</p>

        {/* Live Slot Status */}
        <div className="mt-4 bg-blue-50 rounded-lg p-4 max-w-md mx-auto">
          <div className="flex items-center justify-between mb-2">
            <h3 className="font-semibold text-blue-900 text-sm">Daily Booking Status</h3>
            <button
              onClick={handleManualRefresh}
              disabled={isLoadingSlotStatus || loading}
              className="text-blue-600 hover:text-blue-800 transition-colors disabled:opacity-50"
              title="Refresh slot status"
            >
              <RefreshCw className={`h-4 w-4 ${(isLoadingSlotStatus || loading) ? 'animate-spin' : ''}`} />
            </button>
          </div>
          <div className="text-center">
            {dailyAvailable !== null ? (
              <>
                <p className="text-lg font-bold text-green-600">
                  {dailyAvailable} / {dailyTotal} are available
                </p>
                <div className="w-full bg-gray-200 rounded-full h-2 mt-2">
                  <div
                    className="bg-green-500 h-2 rounded-full transition-all duration-300"
                    style={{ width: `${availabilityPercent}%` }}
                  ></div>
                </div>
              </>
            ) : (
              <p className="text-sm font-medium text-red-600 flex items-center justify-center gap-1">
                <AlertCircle className="h-4 w-4" />
                <span>{liveSlotStatus.error || 'Status currently unavailable'}</span>
              </p>
            )}
            <p className="text-xs text-gray-500 mt-1">
              {pollingPaused
                ? 'Auto-refresh paused after connection errors. Click refresh to retry.'
                : 'Updates automatically every 30 seconds'}
            </p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        {/* Left Column - Custom Calendar */}
        <div className="order-1 lg:order-1">
          <CustomCalendar
            selectedDate={selectedDate}
            onDateSelect={setSelectedDate}
            minDate={new Date()}
          />
        </div>

        {/* Middle Column - Booking Form */}
        <div className="card order-3 lg:order-2">
          <div className="flex items-center mb-4">
            <CheckCircle className="h-5 w-5 text-primary-600 mr-2" />
            <h3 className="text-lg font-semibold text-gray-900">Booking Details</h3>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                <User className="h-4 w-4 inline mr-1" />
                Full Name
              </label>
              <input
                type="text"
                name="name"
                value={bookingForm.name}
                onChange={handleInputChange}
                className="input-field"
                placeholder="Enter your full name"
                required
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                <Phone className="h-4 w-4 inline mr-1" />
                Phone Number
              </label>
              <input
                type="tel"
                name="phone"
                value={bookingForm.phone}
                onChange={handleInputChange}
                className="input-field"
                placeholder="Enter your phone number"
                required
              />

              {/* Weekly Booking Status */}
              {isCheckingWeeklyStatus && (
                <div className="mt-2 text-sm text-blue-600">
                  <div className="flex items-center">
                    <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-blue-600 mr-2"></div>
                    Checking weekly booking status...
                  </div>
                </div>
              )}

              {weeklyBookingStatus && !isCheckingWeeklyStatus && (
                <div className={`mt-2 p-2 rounded-md text-sm ${
                  weeklyBookingStatus.hasBookedThisWeek
                    ? 'bg-red-50 text-red-700 border border-red-200'
                    : 'bg-green-50 text-green-700 border border-green-200'
                }`}>
                  <div className="flex items-center">
                    {weeklyBookingStatus.hasBookedThisWeek ? (
                      <>
                        <span className="text-red-500 mr-1">⚠️</span>
                        <span>You have already booked a slot this week</span>
                      </>
                    ) : (
                      <>
                        <span className="text-green-500 mr-1">✅</span>
                        <span>You can book a slot this week</span>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                <FileText className="h-4 w-4 inline mr-1" />
                Purpose of Visit
              </label>
              <select
                name="purpose"
                value={bookingForm.purpose}
                onChange={handleInputChange}
                className="input-field"
                required
              >
                <option value="" disabled>Select purpose</option>
                <option value="Liquor">Liquor</option>
                <option value="Grocery">Grocery</option>
                <option value="Both">Both (Liquor and Grocery)</option>
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                <MapPin className="h-4 w-4 inline mr-1" />
                Location
              </label>
              <select
                name="location"
                value={bookingForm.location}
                onChange={handleInputChange}
                className="input-field"
                required
              >
                <option value="" disabled>Select location</option>
                <option value="Almora">Almora</option>
                <option value="Bageshwar">Bageshwar</option>
                <option value="Chamoli">Chamoli</option>
                <option value="Champawat">Champawat</option>
                <option value="Dehradun">Dehradun</option>
                <option value="Haridwar">Haridwar</option>
                <option value="Nainital">Nainital</option>
                <option value="Pauri Garhwal">Pauri Garhwal</option>
                <option value="Pithoragarh">Pithoragarh</option>
                <option value="Rudraprayag">Rudraprayag</option>
                <option value="Tehri Garhwal">Tehri Garhwal</option>
                <option value="Uttarkashi">Uttarkashi</option>
                <option value="Udham Singh Nagar">Udham Singh Nagar</option>
                <option value="Others">Others</option>
              </select>
            </div>

            {selectedSlot && selectedDate && (
              <div className="bg-primary-50 border border-primary-200 rounded-lg p-4">
                <p className="text-sm text-primary-800">
                  <strong>Selected Slot:</strong> {selectedDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })} at {selectedSlot}
                </p>
              </div>
            )}

            <button
              type="submit"
              disabled={!selectedSlot || isBooking || Boolean(weeklyBookingStatus && weeklyBookingStatus.hasBookedThisWeek)}
              className="btn-primary w-full disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isBooking
                ? 'Creating Booking...'
                : (weeklyBookingStatus && weeklyBookingStatus.hasBookedThisWeek)
                ? 'Already Booked This Week'
                : 'Confirm Booking'}
            </button>
          </form>
        </div>

        {/* Right Column - Time Slots */}
        <div className="card order-2 lg:order-3">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center">
              <Clock className="h-5 w-5 text-primary-600 mr-2" />
              <h3 className="text-lg font-semibold text-gray-900">Available Time Slots</h3>
            </div>
            {slotsData && !slotsError && (
              <div className="text-sm text-gray-500">
                {dailyAvailable}/{dailyTotal} available • {slotsData.availableSlots.length} slots open
              </div>
            )}
          </div>

          {loading ? (
            <div className="flex justify-center py-8">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary-600"></div>
            </div>
          ) : slotsError && !slotsData ? (
            <div className="text-center py-6 px-3 bg-red-50 border border-red-200 rounded-lg">
              <AlertCircle className="h-6 w-6 text-red-500 mx-auto mb-2" />
              <p className="text-sm font-medium text-red-700">{slotsError}</p>
              <button
                type="button"
                onClick={handleManualRefresh}
                className="mt-3 btn-secondary text-sm inline-flex items-center gap-1"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Retry
              </button>
            </div>
          ) : slotsData ? (
            <div className="space-y-3">
              {slotsError && (
                <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2 flex items-center justify-between">
                  <span>{slotsError}</span>
                  <button
                    type="button"
                    onClick={handleManualRefresh}
                    className="underline font-medium ml-2"
                  >
                    Retry
                  </button>
                </div>
              )}
              <div className="grid grid-cols-2 gap-3">
                {slotsData.slotStatus.map((slotInfo) => {
                  const isSelected = selectedSlot === slotInfo.time;
                  const slotCap = slotInfo.maxCapacity || config.booking.slotCapacity;
                  const spotsLeft = Math.max(0, slotCap - (slotInfo.bookingCount || 0));

                  if (slotInfo.isFullyBooked) {
                    return (
                      <div
                        key={slotInfo.time}
                        className="slot-booked p-3 text-sm font-medium rounded-lg border flex flex-col items-center justify-center cursor-not-allowed"
                        title="This slot is fully booked"
                      >
                        <span className="font-bold">{slotInfo.time}</span>
                        <span className="text-xs opacity-75">Fully Booked</span>
                        <span className="text-xs opacity-75">0/{slotCap} available</span>
                      </div>
                    );
                  }

                  return (
                    <button
                      type="button"
                      key={slotInfo.time}
                      onClick={() => handleSlotSelect(slotInfo.time)}
                      className={`p-3 text-sm font-medium rounded-lg border transition-all duration-200 flex flex-col items-center justify-center ${
                        isSelected ? 'slot-selected' : 'slot-available'
                      }`}
                      title={`${spotsLeft} spots available`}
                    >
                      <span className="font-bold">{slotInfo.time}</span>
                      <span className="text-xs opacity-75">{spotsLeft}/{slotCap} available</span>
                    </button>
                  );
                })}
                {slotsData.slotStatus.length === 0 && (
                  <div className="col-span-2 text-center py-8 text-gray-500">
                    <p>No time slots available for this date.</p>
                    <p className="text-sm mt-1">Please select a different date.</p>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <p className="text-gray-500 text-center py-4">Select a date to view available slots</p>
          )}
        </div>
      </div>

      {/* QR Code Modal */}
      <QRCodeModal
        isOpen={showQRModal}
        onClose={() => setShowQRModal(false)}
        bookingData={bookingConfirmation}
        isUserView={true}
      />
    </div>
  );
};

export default BookingInterface;
