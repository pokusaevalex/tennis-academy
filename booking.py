#show all
def show_available_courts(courts):
    # Write your code here
    for court_id, status in courts.items():
        if status == "available":
            print(court_id, status)

#book court and change status 
def book_court(courts, court_id):
    if court_id not in courts:
        raise ValueError("Court does not exist")

    elif courts[court_id] == "booked":
        raise ValueError("Court is already booked")

    courts[court_id] = "booked"
    print(f"Court {court_id} successfully booked")

def cancel_booking(courts, court_id):
    if court_id not in courts:
        raise ValueError("Court does not exist")

    if courts[court_id] == "available":
        raise ValueError("Court is not booked")

    courts[court_id] = "available"