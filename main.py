courts = {
    1: "available",
    2: "booked",
    3: "available",
    4: "available"
}

def show_available_courts(courts):
    # Write your code here
    for court_id, status in courts.items():
        if status == "available":
            print(court_id, status)
    

show_available_courts(courts)

def book_court(courts, court_id):
    if court_id in courts and courts[court_id] == "available":
        courts[court_id] = "booked"
        # Print successful booking message
        print(f"Court {court_id} is successfully {courts[court_id]}")

    else:
        # Print unsuccessful booking message
        print(f"{court_id} is not available")
        
book_court(courts, 3)
book_court(courts, 2)
book_court(courts, 99)