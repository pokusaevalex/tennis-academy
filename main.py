from booking import book_court, show_available_courts
courts = {
    1: "available",
    2: "booked",
    3: "available",
    4: "available"
}

show_available_courts(courts)
book_court(courts, 3)
book_court(courts, 2)
book_court(courts, 99)