import unittest
from booking import book_court

class TestBooking(unittest.TestCase):
    def test_successful_booking(self):
        courts = {1: "available"}
        book_court(courts, 1)
        self.assertEqual(courts[1], "booked")

    def test_already_booked(self):  
        courts = {1: "booked"}
        # Attempt to book Court 1 again
        with self.assertRaises(ValueError):
            book_court(courts, 1)
        # Verify that its status remains "booked"
        self.assertEqual(courts[1], "booked")

    def test_nonexistent_court(self):

        courts = {1: "available"}

        # Attempt to book Court 99
        with self.assertRaises(ValueError):
            book_court(courts, 99)
       

        # Verify the dictionary remains unchanged
        self.assertEqual(courts, {1: "available"})
        