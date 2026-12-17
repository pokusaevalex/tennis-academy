from booking import book_court, show_available_courts
courts = {
    1: "available",
    2: "booked",
    3: "available",
    4: "available"
}

show_available_courts(courts)

try:
    book_court(courts, "3")
except ValueError as error:
    print(error)

show_available_courts(courts)